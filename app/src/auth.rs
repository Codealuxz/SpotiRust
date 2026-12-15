use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use oauth2::basic::{BasicClient, BasicErrorResponseType};
use oauth2::reqwest;
use oauth2::{
    AuthUrl, AuthorizationCode, ClientId, CsrfToken, EndpointNotSet, EndpointSet,
    PkceCodeChallenge, PkceCodeVerifier, RedirectUrl, RefreshToken, RequestTokenError, Scope,
    TokenResponse, TokenUrl,
};

use crate::secrets;
use crate::config::{
    AUTHORIZE_URL, KEYCHAIN_ACCOUNT, REDIRECT_URI, SCOPES, TOKEN_URL,
};

const DEFAULT_TOKEN_LIFETIME: Duration = Duration::from_secs(3600);
const EXPIRY_MARGIN: Duration = Duration::from_secs(60);
// Sans limite, un réseau muet garderait le verrou de session, et tout ce qui attend un jeton avec lui.
const TOKEN_TIMEOUT: Duration = Duration::from_secs(15);

type OAuthClient =
    BasicClient<EndpointSet, EndpointNotSet, EndpointNotSet, EndpointNotSet, EndpointSet>;

pub enum AuthError {
    LoggedOut,
    Failed(String),
}

struct PendingLogin {
    verifier: PkceCodeVerifier,
    csrf: CsrfToken,
}

struct Session {
    client: OAuthClient,
    client_id: String,
    access: Option<(String, Instant)>,
    refresh: Option<String>,
    pending: Option<PendingLogin>,
}

impl Session {
    fn open(client_id: String, account: &str) -> Result<Self, String> {
        Ok(Self {
            client: oauth_client(&client_id)?,
            client_id,
            access: None,
            refresh: secrets::load(account),
            pending: None,
        })
    }

    fn close(&mut self) {
        self.access = None;
        self.refresh = None;
        self.pending = None;
    }
}

pub struct Auth {
    built_in: String,
    http: reqwest::blocking::Client,
    session: Mutex<Session>,
    // Lu par le fil de l'interface : il ne doit jamais attendre le verrou, tenu pendant un rafraîchissement.
    logged_in: AtomicBool,
}

fn oauth_client(client_id: &str) -> Result<OAuthClient, String> {
    Ok(BasicClient::new(ClientId::new(client_id.to_string()))
        .set_auth_uri(AuthUrl::new(AUTHORIZE_URL.to_string()).map_err(|e| e.to_string())?)
        .set_token_uri(TokenUrl::new(TOKEN_URL.to_string()).map_err(|e| e.to_string())?)
        .set_redirect_uri(RedirectUrl::new(REDIRECT_URI.to_string()).map_err(|e| e.to_string())?))
}

// L'app fournie garde l'entrée de trousseau d'origine, pour ne pas déconnecter les installations existantes.
fn account_for(built_in: &str, client_id: &str) -> String {
    if client_id == built_in {
        KEYCHAIN_ACCOUNT.to_string()
    } else {
        format!("{KEYCHAIN_ACCOUNT}.{client_id}")
    }
}

impl Auth {
    pub fn new(built_in: String, active: String) -> Result<Self, String> {
        let http = reqwest::blocking::ClientBuilder::new()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(TOKEN_TIMEOUT)
            .build()
            .map_err(|e| e.to_string())?;
        let account = account_for(&built_in, &active);
        let session = Session::open(active, &account)?;
        Ok(Self {
            built_in,
            http,
            logged_in: AtomicBool::new(session.refresh.is_some()),
            session: Mutex::new(session),
        })
    }

    fn account(&self, client_id: &str) -> String {
        account_for(&self.built_in, client_id)
    }

    /// Change d'app Spotify : chaque app garde sa propre session dans le trousseau.
    pub fn use_client(&self, client_id: &str) -> Result<(), String> {
        let mut session = self.session();
        if session.client_id != client_id {
            *session = Session::open(client_id.to_string(), &self.account(client_id))?;
            self.logged_in.store(session.refresh.is_some(), Ordering::Relaxed);
        }
        Ok(())
    }

    pub fn forget_client(&self, client_id: &str) {
        secrets::forget(&self.account(client_id));
    }

    fn session(&self) -> std::sync::MutexGuard<'_, Session> {
        self.session.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Session en cours (app, jetons, fin de validité en ms depuis 1970), pour connecter un autre appareil sans repasser par Spotify.
    pub fn export(&self) -> Option<(String, String, String, u64)> {
        let access = self.access_token().ok()?;
        let session = self.session();
        let refresh = session.refresh.clone()?;
        let left = session.access.as_ref().map_or(Duration::ZERO, |(_, expiry)| expiry.saturating_duration_since(Instant::now()));
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        Some((session.client_id.clone(), access, refresh, (now + left).as_millis() as u64))
    }

    pub fn is_logged_in(&self) -> bool {
        self.logged_in.load(Ordering::Relaxed)
    }

    pub fn begin_login(&self) -> Result<(), String> {
        if self.session().client_id.is_empty() {
            return Err("aucune app Spotify reliée".to_string());
        }
        let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
        let mut session = self.session();
        let (authorize_url, csrf) = session
            .client
            .authorize_url(CsrfToken::new_random)
            .add_scopes(SCOPES.iter().map(|scope| Scope::new(scope.to_string())))
            .set_pkce_challenge(challenge)
            .url();
        session.pending = Some(PendingLogin { verifier, csrf });
        drop(session);

        let opened = crate::paths::open_in_browser(authorize_url.as_str())
            .map_err(|e| format!("ouverture du navigateur impossible : {e}"))?;
        if opened.success() {
            Ok(())
        } else {
            Err("la commande d'ouverture du navigateur a échoué".to_string())
        }
    }

    pub fn finish_login(&self, code: &str, state: &str) -> Result<(), String> {
        let (pending, client, client_id) = {
            let mut session = self.session();
            let pending = session.pending.take().ok_or("aucune connexion en attente")?;
            (pending, session.client.clone(), session.client_id.clone())
        };
        if state != pending.csrf.secret() {
            return Err("paramètre state inattendu".to_string());
        }
        let token = client
            .exchange_code(AuthorizationCode::new(code.to_string()))
            .set_pkce_verifier(pending.verifier)
            .request(&self.http)
            .map_err(|e| format!("échange du code refusé : {e}"))?;
        let refresh = token
            .refresh_token()
            .ok_or("Spotify n'a pas renvoyé de jeton de rafraîchissement")?
            .secret()
            .clone();
        let lifetime = token.expires_in().unwrap_or(DEFAULT_TOKEN_LIFETIME);
        let mut session = self.session();
        if session.client_id != client_id {
            return Err("l'app Spotify a changé pendant la connexion".to_string());
        }
        secrets::save(&self.account(&client_id), &refresh);
        session.access = Some((token.access_token().secret().clone(), Instant::now() + lifetime));
        session.refresh = Some(refresh);
        self.logged_in.store(true, Ordering::Relaxed);
        Ok(())
    }

    // Le verrou reste tenu pendant le rafraîchissement : Spotify peut faire tourner le jeton,
    // deux rafraîchissements simultanés invalideraient l'un des deux.
    pub fn access_token(&self) -> Result<String, AuthError> {
        let mut session = self.session();
        if let Some((token, expiry)) = &session.access
            && Instant::now() + EXPIRY_MARGIN < *expiry
        {
            return Ok(token.clone());
        }
        let refresh = session.refresh.clone().ok_or(AuthError::LoggedOut)?;
        let account = self.account(&session.client_id);
        let result = session
            .client
            .exchange_refresh_token(&RefreshToken::new(refresh))
            .request(&self.http);
        match result {
            Ok(token) => {
                if let Some(rotated) = token.refresh_token() {
                    secrets::save(&account, rotated.secret());
                    session.refresh = Some(rotated.secret().clone());
                }
                let lifetime = token.expires_in().unwrap_or(DEFAULT_TOKEN_LIFETIME);
                let access = token.access_token().secret().clone();
                session.access = Some((access.clone(), Instant::now() + lifetime));
                Ok(access)
            }
            Err(RequestTokenError::ServerResponse(response))
                if matches!(
                    *response.error(),
                    BasicErrorResponseType::InvalidGrant | BasicErrorResponseType::InvalidClient
                ) =>
            {
                // Un jeton émis pour une autre app est refusé de la même façon qu'un jeton révoqué.
                secrets::forget(&account);
                session.close();
                self.logged_in.store(false, Ordering::Relaxed);
                Err(AuthError::LoggedOut)
            }
            Err(error) => Err(AuthError::Failed(error.to_string())),
        }
    }

    pub fn invalidate_access(&self) {
        self.session().access = None;
    }

    pub fn logout(&self) {
        let mut session = self.session();
        secrets::forget(&self.account(&session.client_id));
        session.close();
        self.logged_in.store(false, Ordering::Relaxed);
    }
}

/// Spotify dit si un Client ID existe : un échange de code factice répond « invalid_client » pour une app inconnue,
/// « invalid_grant » pour une vraie. Hors ligne ou réponse imprévue, on laisse passer : la connexion le dira.
pub fn check_client_id(http: &reqwest::blocking::Client, client_id: &str) -> Result<(), String> {
    const PROBE_CODE: &str = "verification";
    const PROBE_VERIFIER: &str = "spotirust-verification-du-client-id-0000000000000";
    let form = [
        ("grant_type", "authorization_code"),
        ("code", PROBE_CODE),
        ("redirect_uri", REDIRECT_URI),
        ("client_id", client_id),
        ("code_verifier", PROBE_VERIFIER),
    ];
    let Ok(response) = http.post(TOKEN_URL).form(&form).timeout(TOKEN_TIMEOUT).send() else {
        return Ok(());
    };
    let body: serde_json::Value = response.text().ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
    if body.get("error").and_then(serde_json::Value::as_str) == Some("invalid_client") {
        return Err("Spotify ne connaît pas ce Client ID. Recopie-le depuis la page de ton app sur le tableau de bord développeur.".to_string());
    }
    Ok(())
}
