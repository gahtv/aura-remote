/* Interface language.
 *
 * The English text is the key: tr('Queued {n} tracks', { n }) returns its
 * translation for the browser's language, or the English text itself. The static
 * page is translated once at load. A new language is one more dictionary here;
 * tests/i18n.test.js lists what it misses.
 *
 * Plain script in the browser (window.AuraI18n and tr), CommonJS module under Node.
 */
(function (root) {
  const it = {
    // sign-in
    'Your music. Within reach.': 'La tua musica, a portata di mano.',
    'Settle in. Pick a record. Control Aura on your TV, or cast to a speaker.':
      'Rilassati e scegli un disco. Comanda Aura sulla TV, oppure trasmetti a un altoparlante.',
    'Jellyfin server': 'Server Jellyfin',
    'Username': 'Nome utente',
    'Password': 'Password',
    'Sign in': 'Accedi',
    'Use Quick Connect': 'Usa Quick Connect',
    'Quick Connect code': 'Codice Quick Connect',
    'In Jellyfin on a signed-in device, open your profile → Quick Connect and enter this code.':
      'Su un dispositivo già connesso a Jellyfin, apri il tuo profilo → Quick Connect e inserisci questo codice.',
    'Cancel': 'Annulla',
    'Jellyfin server is required.': 'Inserisci il server Jellyfin.',
    'Quick Connect code expired. Please try again.': 'Il codice Quick Connect è scaduto. Riprova.',
    'Quick Connect is off on this server': 'Quick Connect è disattivato su questo server',
    'Server said {status}.': 'Il server ha risposto {status}.',
    'All three fields are required.': 'Compila tutti e tre i campi.',
    'Wrong username or password.': 'Nome utente o password errati.',
    "Can't reach {server}. Check the address and that you're on the same network.":
      'Impossibile raggiungere {server}. Controlla l\'indirizzo e di essere sulla stessa rete.',
    // header, tabs
    'Mirror': 'Segui',
    'Mirror the TV': 'Segui la schermata della TV',
    'connecting…': 'connessione…',
    'Sign out': 'Esci',
    'Sign out of this remote': 'Esci da questo telecomando',
    'Sign out of this remote?': 'Vuoi uscire da questo telecomando?',
    'Main navigation': 'Navigazione principale',
    'Now': 'In ascolto',
    'Library': 'Libreria',
    'Queue': 'Coda',
    'Remote': 'Telecomando',
    // now playing
    'The listening room': 'La sala d\'ascolto',
    'Now playing': 'In riproduzione',
    "This remote isn't paired with the TV yet.": 'Questo telecomando non è ancora abbinato alla TV.',
    'Pair with TV': 'Abbina alla TV',
    'Aura will ask you to allow this device on the TV.': 'Aura chiederà sulla TV di consentire questo dispositivo.',
    'Waiting for you to allow this device on the TV…': 'In attesa che tu consenta questo dispositivo sulla TV…',
    'Pairing failed — {error}': 'Abbinamento non riuscito: {error}',
    'Waiting…': 'In attesa…',
    'Paired with {device}': 'Abbinato a {device}',
    'the TV': 'TV',
    'no answer from the TV': 'nessuna risposta dalla TV',
    'Nothing playing': 'Nessun brano in riproduzione',
    "Aura isn't running on the TV.": 'Aura non è aperta sulla TV.',
    'Start Aura': 'Avvia Aura',
    'Starting…': 'Avvio…',
    'Starting Aura on the TV…': 'Avvio di Aura sulla TV…',
    'Could not start Aura — {error}': 'Impossibile avviare Aura: {error}',
    'Aura starting…': 'Avvio di Aura…',
    'launch failed': 'avvio non riuscito',
    'Aura is idle. Pick something in Library.': 'Aura è in attesa. Scegli qualcosa in Libreria.',
    "Start Aura automatically when it isn't running": 'Avvia Aura automaticamente quando è chiusa',
    'Playback position': 'Posizione nel brano',
    'Shuffle': 'Casuale',
    'Previous': 'Precedente',
    'Play/Pause': 'Play/Pausa',
    'Next': 'Successivo',
    'Repeat': 'Ripeti',
    'Shuffle on': 'Casuale attivo',
    'Shuffle off': 'Casuale disattivato',
    'Repeat off': 'Ripetizione disattivata',
    'Repeat all': 'Ripeti tutti',
    'Repeat one': 'Ripeti il brano',
    'Lyrics': 'Testo',
    'Lyrics on': 'Testo visibile',
    'Lyrics off': 'Testo nascosto',
    'Nothing playing.': 'Nessun brano in riproduzione.',
    'No lyrics for this track.': 'Nessun testo per questo brano.',
    // library
    'Find your next favourite': 'Trova il tuo prossimo preferito',
    'Your library': 'La tua libreria',
    'Albums': 'Album',
    'Artists': 'Artisti',
    'Playlists': 'Playlist',
    'Tracks': 'Brani',
    'Recent': 'Recenti',
    'Search your music': 'Cerca nella tua musica',
    'Loading…': 'Caricamento…',
    'Library unavailable.': 'Libreria non disponibile.',
    'Nothing here.': 'Non c\'è niente qui.',
    'Nothing played yet.': 'Nessun brano ascoltato finora.',
    'Add to favorites': 'Aggiungi ai preferiti',
    'Remove from favorites': 'Rimuovi dai preferiti',
    "Couldn't change the favorite": 'Impossibile modificare il preferito',
    'No playlists.': 'Nessuna playlist.',
    'No artists.': 'Nessun artista.',
    'No tracks.': 'Nessun brano.',
    'No matches.': 'Nessun risultato.',
    'Artist': 'Artista',
    'Top tracks': 'Brani principali',
    'Play': 'Riproduci',
    'Play album': 'Riproduci album',
    '1 track': '1 brano',
    '{n} tracks': '{n} brani',
    '{albums} albums · {tracks} top tracks': 'Album: {albums} · Brani principali: {tracks}',
    'Tap to expand': 'Tocca per espandere',
    'Close': 'Chiudi',
    // playback
    'Sent to Aura': 'Inviato ad Aura',
    'Queued {n} tracks': '{n} brani in coda',
    'Queued {n} of {total} tracks': '{n} brani in coda su {total}',
    'Queue trimmed to the next {n} tracks': 'Coda ridotta ai prossimi {n} brani',
    'No target available': 'Nessun dispositivo disponibile',
    'Cast failed: {error}': 'Trasmissione non riuscita: {error}',
    'Casting {i} of {n} (Cast has no queue)': 'Trasmissione del brano {i} di {n} (Cast non ha una coda)',
    'Casting to {device}': 'Trasmissione a {device}',
    // queue
    '{i} of {n}': '{i} di {n}',
    'empty': 'vuota',
    'Clear': 'Svuota',
    'Stop playback and clear the queue?': 'Vuoi fermare la musica e svuotare la coda?',
    'Queue cleared': 'Coda svuotata',
    "Couldn't clear the queue": 'Impossibile svuotare la coda',
    'Aura has nothing queued.': 'La coda di Aura è vuota.',
    'Unknown track': 'Brano sconosciuto',
    // devices
    'Play on': 'Riproduci su',
    'Using {device}': 'In uso: {device}',
    'no target': 'nessun dispositivo',
    'selected': 'in uso',
    'emulator': 'emulatore',
    'Aura (remote control)': 'Aura (controllo remoto)',
    'Aura is not running.': 'Aura non è aperta.',
    'Cast targets': 'Dispositivi Cast',
    'Bridge found no targets.': 'Nessun dispositivo trovato.',
    'Rescan': 'Cerca di nuovo',
    // D-pad, mirror
    'Up': 'Su',
    'Down': 'Giù',
    'Left': 'Sinistra',
    'Right': 'Destra',
    'Select': 'Seleziona',
    'Back': 'Indietro',
    'Home': 'Home',
    'Mirroring lives in the top bar. While this tab is open the view stays put, so you can drive the TV without being pulled back to its screen.':
      '"Segui" è nella barra in alto. Finché questa scheda è aperta la vista resta ferma, così puoi comandare la TV senza cambiare schermata sul telefono.',
    'The D-pad only reaches {device}, the TV this bridge is paired with.': 'Le frecce comandano solo {device}, la TV abbinata.',
    'The D-pad only reaches the TV this bridge is paired with.': 'Le frecce comandano solo la TV abbinata.',
    'input failed': 'comando non riuscito',
    'Mirroring the TV': 'Il telefono segue la TV',
    'Mirroring the TV — tap to stop': 'Il telefono segue la TV: tocca per interrompere',
    'Mirroring off': 'Il telefono non segue più la TV',
    'Mirroring only follows {device}': 'Si può seguire solo {device}',
    'Mirroring only follows the TV this bridge is paired with': 'Si può seguire solo la TV abbinata',
  };
  const dictionaries = { it };

  // The first of the browser's languages there is a text for; English needs none.
  function pickLanguage(languages) {
    for (const tag of languages) {
      const language = String(tag || '').toLowerCase().split('-')[0];
      if (language === 'en' || Object.hasOwn(dictionaries, language)) return language;
    }
    return 'en';
  }

  const nav = root.navigator || {};
  let language = pickLanguage(nav.languages?.length ? nav.languages : [nav.language]);

  // Own keys only, so a text like 'constructor' is never read off Object.prototype.
  const own = (object, key) => (object != null && Object.hasOwn(object, key) ? object[key] : undefined);

  function tr(text, values = {}) {
    return (own(own(dictionaries, language), text) ?? text)
      .replace(/\{(\w+)\}/g, (hole, name) => (Object.hasOwn(values, name) ? String(values[name]) : hole));
  }

  const ATTRIBUTES = ['title', 'aria-label', 'placeholder'];

  function translatePage(doc) {
    if (language === 'en') return;
    doc.documentElement.lang = language;
    const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const text = node.nodeValue.trim();
      if (text && !node.parentNode.closest('script, [translate="no"]')) node.nodeValue = node.nodeValue.replace(text, () => tr(text));
    }
    doc.querySelectorAll(ATTRIBUTES.map(a => `[${a}]`).join()).forEach(el => {
      if (el.closest('[translate="no"]')) return;
      ATTRIBUTES.forEach(a => {
        if (el.hasAttribute(a)) el.setAttribute(a, tr(el.getAttribute(a)));
      });
    });
  }

  const api = { dictionaries, pickLanguage, tr, translatePage, ATTRIBUTES, use: l => { language = l; } };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.AuraI18n = api;
    root.tr = tr;
    translatePage(root.document);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
