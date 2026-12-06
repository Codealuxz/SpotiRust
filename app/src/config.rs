pub const APP_NAME: &str = "SpotiRust";

pub const CLIENT_ID_VARIABLE: &str = "SPOTIFY_CLIENT_ID";
// Aucun identifiant dans le dépôt : il vient de la variable au lancement, sinon de celle présente à la compilation.
pub const BUNDLED_CLIENT_ID: Option<&str> = option_env!("SPOTIFY_CLIENT_ID");

pub const LOOPBACK_ADDRESS: &str = "127.0.0.1:8888";
pub const ORIGIN: &str = "http://127.0.0.1:8888";
pub const REDIRECT_URI: &str = "http://127.0.0.1:8888/callback";
pub const CALLBACK_PATH: &str = "/callback";

pub const AUTHORIZE_URL: &str = "https://accounts.spotify.com/authorize";
pub const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";
pub const API_BASE: &str = "https://api.spotify.com";

pub const SCOPES: [&str; 17] = [
    "streaming",
    "user-read-email",
    "user-read-private",
    "user-modify-playback-state",
    "user-read-playback-state",
    "user-read-currently-playing",
    "user-read-recently-played",
    "user-top-read",
    "user-library-read",
    // Artistes suivis (liste latérale) et position de reprise des épisodes.
    "user-follow-read",
    "user-read-playback-position",
    "user-library-modify",
    "playlist-read-private",
    "playlist-read-collaborative",
    "playlist-modify-public",
    "playlist-modify-private",
    "ugc-image-upload",
];

pub const KEYCHAIN_SERVICE: &str = "fr.codealuxz.spotirust";
pub const KEYCHAIN_ACCOUNT: &str = "spotify-refresh-token";

pub const UI_DIRECTORY_VARIABLE: &str = "SPOTIRUST_UI_DIR";
