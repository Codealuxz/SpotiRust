// Appelée quand le plugin est activé, et à chaque fois que ce fichier change.
export function activate(spotirust) {
  spotirust.ui.addButton({
    label: '__NAME__',
    icon: 'sparkle',
    onClick: () => spotirust.ui.toast(`En cours : ${spotirust.player.state().track?.name ?? 'rien'}`),
  });
}
