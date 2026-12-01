/* Shared drafting and microphone controls for learning answers. */
(function () {
  const bucket = 'learning-recordings';
  const maxRecordingMs = 10 * 60 * 1000;
  const content = document.querySelector('#content');
  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  const canRecord = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  const OfflineAudio = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const canTranscribe = Boolean(OfflineAudio && window.Worker && window.WebAssembly);
  const android = /Android/i.test(navigator.userAgent);
  const micPolicy = document.permissionsPolicy || document.featurePolicy;
  const fields = new Map();
  const unsavedPreviews = new Map();
  const answerSelector = 'textarea[data-answer], textarea[data-voice-reply]';
  const localAudio = new Map();
  const remoteAudio = new Set();
  let database, active, audioSync, syncAgain, owner, generation = 0, syncTimer, listed = false;
  let transcription, transcriptionWorker;

  function openAudioDatabase() {
    if (!database) database = new Promise((resolve, reject) => {
      const request = indexedDB.open('pflegefokus-recordings', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('recordings', {keyPath: ['user', 'key']}).createIndex('user', 'user');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { database = null; throw error; });
    return database;
  }

  async function audioTransaction(mode, action) {
    const db = await openAudioDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('recordings', mode);
      const request = action(transaction.objectStore('recordings'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  function note(ui, text) {
    if (ui.tools.isConnected && ui.status.textContent !== text) ui.status.textContent = text;
  }

  function refreshAudio(ui) {
    const local = localAudio.get(ui.key);
    const hasAudio = local?.pending ? Boolean(local.blob) : remoteAudio.has(ui.key) || Boolean(local?.blob);
    ui.hasAudio = hasAudio;
    refreshButtons(ui);
    refreshPreviousAnswer(ui);
  }

  function refreshPreviousAnswer(ui) {
    if (ui.previousAnswer) {
      ui.previousAnswer.hidden = !ui.hasAudio && !ui.field.value.trim() && !hasPreview(ui);
    }
  }

  function detachPlayback(ui) {
    if (!ui.player) return;
    ui.player.pause();
    ui.player.removeAttribute('src');
    ui.player.load();
    ui.player.hidden = true;
    if (ui.url) URL.revokeObjectURL(ui.url);
    ui.url = null;
    ui.playbackBlob = null;
  }

  async function updateLocalAudio(record) {
    await audioTransaction('readwrite', store => store.put(record));
    if (owner !== record.user) return;
    localAudio.set(record.key, record);
    const ui = fields.get(record.key);
    if (ui) {
      detachPlayback(ui);
      refreshAudio(ui);
      note(ui, record.blob ? 'Aufnahme auf diesem Gerät gespeichert.' : 'Aufnahme auf diesem Gerät gelöscht.');
    }
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncAudio, 700);
  }

  async function readRemoteAudio(user, session) {
    const names = new Set();
    let offset = 0;
    while (true) {
      const {data, error} = await cloudClient.storage.from(bucket).list(user, {limit: 100, offset, sortBy: {column: 'name', order: 'asc'}});
      if (error) throw error;
      for (const file of data) if (file.name.endsWith('.audio')) names.add(file.name.slice(0, -6));
      if (data.length < 100) break;
      offset += data.length;
    }
    if (session !== generation) return;
    names.forEach(name => remoteAudio.add(name));
    listed = true;
    fields.forEach(refreshAudio);
  }

  async function setOwner(user) {
    if (owner === user) return;
    if (active) active.discard = true;
    stopCapture();
    cancelTranscription();
    closeTranscriptionWorker();
    generation++;
    const session = generation;
    owner = user;
    localAudio.clear();
    remoteAudio.clear();
    listed = false;
    unsavedPreviews.clear();
    fields.forEach(ui => {
      detachPlayback(ui);
      restorePreviews(ui);
      refreshAudio(ui);
    });
    if (!user) return;
    scan();
    try {
      const records = await audioTransaction('readonly', store => store.index('user').getAll(user));
      if (session !== generation) return;
      records.forEach(record => {if (!localAudio.has(record.key)) localAudio.set(record.key, record);});
      fields.forEach(refreshAudio);
    } catch {
      // Typing remains available if local recording storage is blocked.
    }
    syncAudio();
  }

  async function syncAudio() {
    if (!owner || !cloudClient || !navigator.onLine) return;
    if (audioSync) {syncAgain = true; return;}
    const session = generation;
    const user = owner;
    audioSync = true;
    try {
      if (!listed) await readRemoteAudio(user, session);
      for (const record of localAudio.values()) {
        if (session !== generation) break;
        if (!record.pending) continue;
        const storage = cloudClient.storage.from(bucket);
        const path = user+'/'+record.key+'.audio';
        const result = record.blob ? await storage.upload(path, record.blob, {upsert: true, contentType: record.blob.type.split(';')[0] || 'audio/webm'})
          : await storage.remove([path]);
        if (result.error) throw result.error;
        if (session !== generation || localAudio.get(record.key) !== record) continue;
        // Compare in the same local transaction so a newer recording stays queued.
        const updated = {...record, pending: false};
        await audioTransaction('readwrite', store => {
          const request = store.get([user,record.key]);
          request.onsuccess = () => {if(request.result?.version===record.version)store.put(updated);};
          return request;
        });
        if (session !== generation || localAudio.get(record.key) !== record) continue;
        // Once synced, read the latest recording from cloud when the device is online.
        localAudio.set(record.key, updated);
        if (record.blob) remoteAudio.add(record.key);
        else remoteAudio.delete(record.key);
        const ui = fields.get(record.key);
         if (ui && !ui.audioBusy && active?.ui !== ui && !hasPreview(ui) && !ui.retryDictation) {
          note(ui, record.blob ? 'Aufnahme mit deinem Konto synchronisiert.' : 'Aufnahme auch im Konto gelöscht.');
        }
      }
    } catch {
      if (session === generation) fields.forEach(ui => {
         if (!ui.audioBusy && localAudio.get(ui.key)?.pending && active?.ui !== ui && !hasPreview(ui) && !ui.retryDictation) {
          note(ui, 'Änderung ist auf diesem Gerät gespeichert. Die Cloud-Synchronisierung steht noch aus.');
        }
      });
    } finally {
      audioSync = false;
      if (syncAgain) {syncAgain = false; if (owner) queueMicrotask(syncAudio);}
    }
  }

  async function loadRecording(ui) {
    if (ui.playbackBlob) return ui.playbackBlob;
    const session = generation;
    const path = owner+'/'+ui.key+'.audio';
    const local = localAudio.get(ui.key);
    let blob = local?.blob;
    if (navigator.onLine && remoteAudio.has(ui.key) && !local?.pending) {
      note(ui, 'Aufnahme wird geladen …');
      try {
        const result = await cloudClient.storage.from(bucket).download(path);
        if (!result.error) blob = result.data;
        else if (Number(result.error.statusCode) === 404) {
          if (generation !== session || localAudio.get(ui.key) !== local) return;
          remoteAudio.delete(ui.key);
          localAudio.delete(ui.key);
          const user = owner;
          await audioTransaction('readwrite', store => store.delete([user, ui.key]));
          if (session !== generation) return;
          refreshAudio(ui);
          note(ui, 'Diese Aufnahme wurde im Konto gelöscht.');
          return;
        }
      } catch { /* Offline playback can still use the local file. */ }
    }
    if (session !== generation || localAudio.get(ui.key) !== local || !ui.tools.isConnected) return;
    if (!blob) {
      note(ui, 'Aufnahme gerade nicht verfügbar.');
      return;
    }
    return blob;
  }

  async function playAudio(ui) {
    if (!owner || ui.audioBusy) return;
    if (active) {
      note(ui, 'Beende zuerst die laufende Aufnahme oder das Diktat.');
      return;
    }
    if (!ui.url) {
      ui.audioBusy = true;
      refreshButtons(ui);
      try {
        const blob = await loadRecording(ui);
        if (!blob || !ui.field.isConnected) return;
        if (active) {
          note(ui, 'Beende zuerst die laufende Aufnahme oder das Diktat.');
          return;
        }
        ui.url = URL.createObjectURL(blob);
        ui.playbackBlob = blob;
        ui.player.src = ui.url;
        ui.player.hidden = false;
        note(ui, '');
      } finally {
        ui.audioBusy = false;
        refreshButtons(ui);
      }
    }
    fields.forEach(other => {if (other !== ui) other.player.pause();});
    ui.player.play().catch(() => note(ui, 'Tippe im Audioplayer auf Wiedergabe.'));
  }

  function saveDraft(ui) {
    if (!owner || owner !== cloudUser?.id) return;
    (state.answerDrafts ??= {})[ui.key] = {text: ui.field.value, updated: Date.now()};
    state.lastAnswer = {key: ui.key, tab};
    save();
    note(ui, cloudLocalSaved ? 'Auf diesem Gerät gespeichert.' : 'Lokales Speichern fehlgeschlagen.');
  }

  function microphoneError(error) {
    if (micPolicy?.allowsFeature('microphone') === false) {
      return 'Diese Ansicht blockiert das Mikrofon. Öffne PflegeFokus direkt im Browser oder tippe deine Antwort.';
    }
    switch (error) {
      case 'NotAllowedError':
      case 'not-allowed':
      case 'SecurityError':
        return 'Mikrofonzugriff verweigert. Erlaube ihn für PflegeFokus in den Website- und Geräteeinstellungen. Du kannst deine Antwort auch tippen.';
      case 'NotReadableError':
      case 'audio-capture':
        return 'Das Mikrofon ist gerade nicht erreichbar. Schließe andere Apps mit Mikrofonzugriff und versuche es erneut.';
      case 'NotFoundError':
        return 'Der Browser hat kein Mikrofon gefunden.';
      case 'network':
        return 'Der Spracherkennungsdienst ist nicht erreichbar. Prüfe die Internetverbindung.';
      case 'service-not-allowed':
        return 'Der Browser hat den Spracherkennungsdienst in dieser Sitzung abgelehnt.';
      case 'no-speech':
        return 'Es wurde keine Sprache erkannt. Warte auf „Sprich jetzt“, bevor du sprichst.';
      case 'language-not-supported':
        return 'Die Spracherkennung für Deutsch ist in diesem Browser gerade nicht verfügbar.';
      default:
        return 'Mikrofon oder Spracherkennung konnte nicht gestartet werden.';
    }
  }

  function refreshButtons(ui) {
    const capture = active?.ui === ui ? active : null;
    const recording = capture?.mode === 'record' && !capture.ending;
    const dictating = capture?.mode === 'dictate' && !capture.ending;
    ui.dictate.lastElementChild.textContent = dictating ? 'Beenden' : ui.retryDictation ? 'Weiter diktieren' : 'Diktieren';
    ui.dictate.dataset.running = String(dictating);
    ui.dictate.disabled = !Speech || ui.audioBusy || Boolean(capture && !dictating);
    if (ui.search) return;
    const paused = capture?.recorder?.state === 'paused';
    ui.record.lastElementChild.textContent = recording ? 'Beenden' : 'Aufnehmen';
    ui.record.dataset.running = String(recording);
    ui.record.disabled = !canRecord || ui.audioBusy || Boolean(capture && !recording);
    ui.captureBar.hidden = !recording || !capture.recorder;
    ui.pause.lastElementChild.textContent = paused ? 'Fortsetzen' : 'Pausieren';
    ui.captureBar.dataset.paused = String(paused);
    ui.media.hidden = !ui.hasAudio || Boolean(capture);
    ui.play.hidden = !ui.player.hidden;
    ui.play.disabled = !ui.hasAudio || ui.audioBusy || Boolean(capture);
    ui.remove.disabled = ui.play.disabled;
    ui.convert.hidden = !ui.hasAudio || !canTranscribe;
    const converting = transcription?.ui === ui;
    ui.convert.disabled = ui.play.disabled && !converting;
    ui.convert.lastElementChild.textContent = converting ? 'Umwandlung abbrechen'
      : ui.previews.recording.field.value.trim() ? 'Erneut umwandeln' : 'In Text umwandeln';
    for (const [kind, preview] of Object.entries(ui.previews)) {
      preview.field.readOnly = kind === 'dictation' ? capture?.mode === 'dictate' : converting;
      preview.accept.disabled = !preview.field.value.trim() || Boolean(capture) || preview.field.readOnly;
    }
    ui.live.hidden = !dictating || !ui.live.textContent;
  }

  function hasPreview(ui) {
    return Object.values(ui.previews).some(preview => preview.field.value.trim());
  }

  function previewKey(ui, kind) {
    return 'pflegefokus-voice-preview:'+JSON.stringify([owner, ui.key, kind]);
  }

  function savePreview(ui, kind, value) {
    // Keep unaccepted practice drafts on this device. Forum composers keep their usual lifetime.
    if (!ui.field.dataset.answer) return true;
    const key = previewKey(ui, kind);
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
      unsavedPreviews.delete(key);
      return true;
    } catch {
      unsavedPreviews.set(key, value);
      return false;
    }
  }

  function restorePreviews(ui) {
    for (const kind of Object.keys(ui.previews)) {
      let value = '';
      if (owner && ui.field.dataset.answer) {
        const key = previewKey(ui, kind);
        try { value = unsavedPreviews.get(key) ?? localStorage.getItem(key) ?? ''; } catch {}
      }
      showPreview(ui, kind, value);
    }
  }

  function showPreview(ui, kind, value) {
    const preview = ui.previews[kind];
    preview.field.value = value;
    preview.group.hidden = !value.trim();
    refreshButtons(ui);
    refreshPreviousAnswer(ui);
  }

  function joinText(first, second) {
    return [first.trimEnd(), second.trim()].filter(Boolean).join(' ');
  }

  function exceedsAnswerLimit(field, text) {
    return field.maxLength >= 0 && text.length > field.maxLength;
  }

  function takeTranscript(ui, kind) {
    const preview = ui.previews[kind].field;
    const text = preview.value.trim();
    if (!text || active?.ui === ui) return;
    const original = ui.field.value;
    const value = joinText(original, text);
    if (exceedsAnswerLimit(ui.field, value)) {
      note(ui, 'Die Antwort wäre zu lang. Kürze den Text in der Vorschau.');
      preview.focus();
      return;
    }
    ui.field.value = value;
    ui.field.dispatchEvent(new Event('input', {bubbles:true}));
    if (ui.field.dataset.answer && !cloudLocalSaved) {
      ui.field.value = original;
      ui.field.dispatchEvent(new Event('input', {bubbles:true}));
      note(ui, 'Die Antwort konnte nicht gespeichert werden. Der Text bleibt in der Vorschau.');
      return;
    }
    const cleared = savePreview(ui, kind, '');
    showPreview(ui, kind, '');
    ui.field.classList.add('answer-expanded');
    note(ui, cleared ? 'Text in die Antwort übernommen.' : 'Text übernommen. Die gespeicherte Vorschau konnte nicht entfernt werden.');
    ui.field.focus({preventScroll:true});
    ui.field.scrollIntoView({block:'nearest'});
  }

  function closeTranscriptionWorker() {
    transcriptionWorker?.terminate();
    transcriptionWorker = null;
  }

  function finishTranscription(job) {
    if (transcription !== job) return false;
    transcription = null;
    job.ui.audioBusy = false;
    refreshButtons(job.ui);
    return job.ui.field.isConnected;
  }

  function cancelTranscription() {
    if (!transcription) return;
    finishTranscription(transcription);
    closeTranscriptionWorker();
  }

  function transcriptionFailed(job, message) {
    if (transcription !== job) return;
    closeTranscriptionWorker();
    if (finishTranscription(job)) note(job.ui, message);
  }

  function receiveTranscription(job, data) {
    if (transcription !== job) return;
    const {ui} = job;
    if (data.status === 'loading') {
      note(ui, 'Sprachdateien werden geladen … Beim ersten Mal sind es rund 66 MB.');
      return;
    }
    if (data.status === 'running') {
      note(ui, 'Die gesamte Aufnahme wird in Text umgewandelt …');
      return;
    }
    if (data.status === 'error') {
      const message = data.phase === 'loading'
        ? 'Die Sprachdateien konnten nicht geladen werden. Prüfe die Internetverbindung und versuche es erneut.'
        : 'Die Aufnahme konnte nicht in Text umgewandelt werden. Du kannst sie weiterhin anhören.';
      transcriptionFailed(job, message);
      return;
    }
    if (data.status !== 'done' || !finishTranscription(job)) return;
    const text = data.text.trim();
    if (!text) {
      note(ui, 'In dieser Aufnahme wurde keine Sprache erkannt.');
    } else {
      const saved = savePreview(ui, 'recording', text);
      showPreview(ui, 'recording', text);
      note(ui, saved ? 'Aufnahme umgewandelt. Prüfe den Text und tippe auf „Übernehmen“.'
        : 'Aufnahme umgewandelt. Die Textvorschau konnte nicht auf diesem Gerät gespeichert werden.');
      ui.previews.recording.group.scrollIntoView({block:'nearest'});
    }
  }

  async function transcribeAudio(ui) {
    if (transcription?.ui === ui) {
      cancelTranscription();
      note(ui, 'Umwandlung abgebrochen.');
      return;
    }
    if (!owner || !ui.hasAudio || ui.audioBusy || !canTranscribe) return;
    if (active) {
      note(ui, 'Beende zuerst die laufende Aufnahme oder das Diktat.');
      return;
    }
    if (transcription) {
      note(ui, 'Eine andere Aufnahme wird gerade in Text umgewandelt.');
      return;
    }
    const job = {ui};
    transcription = job;
    ui.audioBusy = true;
    ui.player.pause();
    refreshButtons(ui);
    note(ui, 'Aufnahme wird vorbereitet …');
    try {
      const blob = await loadRecording(ui);
      if (transcription !== job || !ui.field.isConnected) return;
      if (!blob) {
        finishTranscription(job);
        return;
      }
      note(ui, 'Aufnahme wird für die Spracherkennung vorbereitet …');
      const decoder = new OfflineAudio(1, 1, 16000);
      const audio = await decoder.decodeAudioData(await blob.arrayBuffer());
      if (transcription !== job || !ui.field.isConnected) return;
      const samples = audio.getChannelData(0).slice();
      for (let channel = 1; channel < audio.numberOfChannels; channel++) {
        const input = audio.getChannelData(channel);
        for (let i = 0; i < samples.length; i++) samples[i] += input[i];
      }
      if (audio.numberOfChannels > 1) {
        for (let i = 0; i < samples.length; i++) samples[i] /= audio.numberOfChannels;
      }
      if (!transcriptionWorker) transcriptionWorker = new Worker('./transcription-worker.js?v=2', {type:'module'});
      transcriptionWorker.onmessage = event => receiveTranscription(job, event.data);
      transcriptionWorker.onerror = () => transcriptionFailed(job, 'Die Spracherkennung konnte nicht gestartet werden. Prüfe die Internetverbindung und versuche es erneut.');
      transcriptionWorker.postMessage(samples, [samples.buffer]);
    } catch {
      transcriptionFailed(job, 'Die Aufnahme konnte nicht für die Spracherkennung geöffnet werden. Du kannst sie weiterhin anhören.');
    }
  }

  function finishDictation(capture) {
    const {ui} = capture;
    const text = joinText(capture.text, recognitionText(capture));
    if (capture.discard || capture.session !== generation) {
      releaseCapture(capture);
      return;
    }
    checkpointDictation(capture);
    releaseCapture(capture);
    if (!ui.field.isConnected) return;
    if (ui.search) {
      if (text) {
        ui.field.value = text;
        ui.field.dispatchEvent(new Event('input', {bubbles:true}));
        note(ui, 'Diktat in die Suche eingefügt.');
      } else {
        note(ui, microphoneError(capture.speechError || 'no-speech'));
      }
      return;
    }
    if (capture.checkpoint) showPreview(ui, 'dictation', capture.checkpoint);
    const error = capture.speechError;
    const interrupted = !capture.ending || !text || Boolean(error && error !== 'no-speech');
    if (interrupted) {
      const blocked = micPolicy?.allowsFeature('microphone') === false ||
        ['not-allowed', 'NotAllowedError', 'SecurityError', 'audio-capture', 'NotReadableError', 'NotFoundError'].includes(error);
      ui.retryDictation = !blocked && !['service-not-allowed', 'language-not-supported'].includes(error);
      refreshButtons(ui);
      const message = microphoneError(error || 'no-speech');
      const retained = capture.checkpoint ? ' Der bisher erkannte Text steht in der Vorschau.' : '';
      const retry = ui.retryDictation ? ' Tippe auf „Weiter diktieren“, um fortzufahren.' : '';
      const fallback = canRecord && !blocked ? ' Du kannst auch „Aufnehmen“ wählen.' : '';
      note(ui, message + retained + retry + fallback);
    } else {
      note(ui, 'Tippe auf „Übernehmen“, um den diktierten Text zur Antwort hinzuzufügen.');
    }
    if (capture.previewSaved === false) {
      note(ui, ui.status.textContent + ' Die Vorschau konnte nicht auf diesem Gerät gespeichert werden.');
    }
  }

  function checkpointDictation(capture) {
    if (capture.ui.search || capture.discard || capture.session !== generation) return;
    const spoken = joinText(capture.text, recognitionText(capture));
    if (!spoken) return;
    const value = joinText(capture.previewBase, spoken);
    if (capture.checkpoint === value) return;
    capture.checkpoint = value;
    // A mobile browser can rebuild or close the view before the recognizer finishes.
    capture.previewSaved = savePreview(capture.ui, 'dictation', value);
  }

  function closeDictation(capture) {
    capture.ending = true;
    finishDictation(capture);
    capture.recognition?.abort();
  }

  function recognitionText(capture) {
    return joinText(capture.segment, capture.interim);
  }

  function recognitionEnded(capture) {
    clearTimeout(capture.startNotice);
    const segment = recognitionText(capture);
    const retryable = !capture.speechError || capture.speechError === 'no-speech';
    capture.emptyAttempts = segment ? 0 : capture.emptyAttempts + 1;
    if (capture.ending || capture.discard || capture.ui.search || !retryable || capture.emptyAttempts >= 3) {
      finishDictation(capture);
      return;
    }
    capture.text = joinText(capture.text, segment);
    capture.segment = '';
    capture.interim = '';
    capture.speechError = null;
    capture.recognition = null;
    note(capture.ui, 'Diktat wird fortgesetzt …');
    capture.restartTimer = setTimeout(() => startRecognition(capture), 180);
  }

  function startRecognition(capture) {
    if (active !== capture || capture.ending || capture.discard) return;
    try {
      const recognizer = new Speech();
      capture.recognition = recognizer;
      recognizer.lang = 'de-DE';
      // Mobile sessions can end during a pause. Restarting them preserves earlier segments.
      recognizer.continuous = !android;
      recognizer.interimResults = true;
      const isCurrent = () => active === capture && capture.recognition === recognizer;
      recognizer.onstart = () => {
        if (!isCurrent()) return;
        clearTimeout(capture.startNotice);
        if (!capture.ending) note(capture.ui, 'Diktat läuft. Sprich jetzt.');
      };
      recognizer.onresult = event => {
        if (!isCurrent() || capture.discard) return;
        const final = [], interim = [];
        // Results contain the full session, including earlier unchanged results.
        for (const result of Array.from(event.results)) {
          (result.isFinal ? final : interim).push(result[0].transcript);
        }
        capture.segment = final.join(' ').trim();
        capture.interim = interim.join(' ').trim();
        checkpointDictation(capture);
        if (capture.ui.live) {
          capture.ui.live.textContent = joinText(capture.text, recognitionText(capture));
          capture.ui.live.hidden = !capture.ui.live.textContent;
        }
      };
      recognizer.onerror = event => {
        if (!isCurrent() || capture.discard) return;
        capture.speechError = event.error;
        if (event.error !== 'no-speech' && event.error !== 'aborted') {
          note(capture.ui, microphoneError(event.error));
        }
      };
      recognizer.onend = () => {
        if (isCurrent()) recognitionEnded(capture);
      };
      recognizer.start();
    } catch (error) {
      capture.speechError = error.name;
      finishDictation(capture);
    }
  }

  function releaseCapture(capture) {
    if (active === capture) active = null;
    clearTimeout(capture.timer);
    clearTimeout(capture.startNotice);
    clearTimeout(capture.stopNotice);
    clearTimeout(capture.restartTimer);
    clearInterval(capture.clock);
    if (capture.ui.live) capture.ui.live.textContent = '';
    refreshButtons(capture.ui);
  }

  function stopCapture() {
    const capture = active;
    if (!capture || capture.ending) return;
    capture.ending = true;
    clearTimeout(capture.timer);
    clearTimeout(capture.startNotice);
    refreshButtons(capture.ui);
    if (capture.mode === 'dictate') {
      if (!capture.recognition) {
        finishDictation(capture);
        return;
      }
      if (!capture.speechError) note(capture.ui, 'Diktat wird abgeschlossen …');
      try {
        capture.stopNotice = setTimeout(() => {
          if (active !== capture) return;
          closeDictation(capture);
        }, 2500);
        capture.recognition.stop();
      } catch {
        finishDictation(capture);
      }
      return;
    }
    if (!capture.recorder) {
      releaseCapture(capture);
      note(capture.ui, 'Aufnahme abgebrochen, bevor das Mikrofon bereit war.');
      return;
    }
    if (capture.recorder.state === 'inactive') return;
    note(capture.ui, 'Aufnahme wird gespeichert …');
    try {
      capture.recorder.stop();
    } catch {
      capture.stream.getTracks().forEach(track => track.stop());
      releaseCapture(capture);
      note(capture.ui, 'Die Aufnahme konnte nicht abgeschlossen werden.');
    }
  }

  function elapsedRecording(capture) {
    return capture.elapsed + (capture.startedAt === null ? 0 : performance.now() - capture.startedAt);
  }

  function showRecordingTime(capture) {
    const seconds = Math.floor(elapsedRecording(capture) / 1000);
    capture.ui.clock.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }

  function pauseRecording(ui) {
    const capture = active;
    if (capture?.ui !== ui || capture.ending || !capture.recorder) return;
    try {
      if (capture.recorder.state === 'recording') {
        capture.recorder.pause();
        capture.elapsed = elapsedRecording(capture);
        capture.startedAt = null;
        clearTimeout(capture.timer);
        note(ui, 'Aufnahme pausiert.');
      } else if (capture.recorder.state === 'paused') {
        capture.recorder.resume();
        capture.startedAt = performance.now();
        capture.timer = setTimeout(stopCapture, Math.max(0, maxRecordingMs - capture.elapsed));
        note(ui, 'Aufnahme läuft. Sprich jetzt.');
      } else {
        return;
      }
      showRecordingTime(capture);
      refreshButtons(ui);
    } catch {
      note(ui, 'Der Aufnahmestatus konnte nicht geändert werden.');
    }
  }

  function createRecorder(stream) {
    const opus = 'audio/webm;codecs=opus';
    if (window.MediaRecorder.isTypeSupported?.(opus)) {
      return new MediaRecorder(stream, {mimeType: opus});
    }
    return new MediaRecorder(stream);
  }

  async function recordAudio(capture) {
    const {ui} = capture;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio:true});
      if (active !== capture) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      clearTimeout(capture.startNotice);
      capture.stream = stream;
      const recorder = createRecorder(stream);
      const chunks = [];
      capture.recorder = recorder;
      recorder.ondataavailable = event => {if (event.data.size) chunks.push(event.data);};
      recorder.onerror = event => {
        stream.getTracks().forEach(track => track.stop());
        note(ui, 'Die Audioaufnahme wurde unterbrochen'+(event.error?.name ? ' ('+event.error.name+').' : '.'));
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach(track => track.stop());
        const blob = new Blob(chunks, {type: recorder.mimeType || chunks[0]?.type});
        try {
          if (capture.discard || capture.session !== generation) return;
          if (blob.size) {
            await updateLocalAudio({user:capture.user, key:ui.key, blob, pending:true, version:crypto.randomUUID()});
          } else {
            note(ui, 'Die Aufnahme war leer. Warte beim nächsten Versuch auf „Aufnahme läuft“.');
          }
        } catch {
          if (capture.session === generation) {
            localAudio.set(ui.key, {blob, pending:false});
            detachPlayback(ui);
            refreshAudio(ui);
            note(ui, 'Aufnahme ist bis zum Neuladen abspielbar. Der Browser hat das Speichern abgelehnt.');
          }
        } finally {
          releaseCapture(capture);
        }
      };
      recorder.start(1000);
      capture.elapsed = 0;
      capture.startedAt = performance.now();
      clearTimeout(capture.timer);
      capture.timer = setTimeout(stopCapture, maxRecordingMs);
      capture.clock = setInterval(() => showRecordingTime(capture), 250);
      showRecordingTime(capture);
      refreshButtons(ui);
      note(ui, 'Aufnahme läuft. Sprich jetzt.');
    } catch (error) {
      if (active !== capture) return;
      capture.stream?.getTracks().forEach(track => track.stop());
      releaseCapture(capture);
      note(ui, microphoneError(error.name));
    }
  }

  function startCapture(ui, mode) {
    if (!owner || ui.audioBusy) return;
    if (active) {
      if (active.ui === ui && active.mode === mode) stopCapture();
      else note(ui, 'Beende zuerst die laufende Aufnahme oder das Diktat.');
      return;
    }
    if (!window.isSecureContext && typeof window.isSecureContext === 'boolean') {
      note(ui, 'Die Sprachfunktion benötigt eine sichere Verbindung. Öffne PflegeFokus über HTTPS oder tippe deine Antwort.');
      return;
    }
    if (micPolicy?.allowsFeature('microphone') === false) {
      note(ui, microphoneError('NotAllowedError'));
      return;
    }
    const record = mode === 'record';
    if (record && ui.hasAudio && !confirm('Die gespeicherte Aufnahme ersetzen?')) return;
    fields.forEach(other => other.player.pause());
    const capture = {
      ui, mode, user: owner, session: generation, text: '', segment: '', interim: '', emptyAttempts: 0,
      previewBase: ui.previews?.dictation.field.value ?? ''
    };
    if (!record) ui.retryDictation = false;
    active = capture;
    refreshButtons(ui);
    note(ui, record ? 'Mikrofonzugriff wird angefragt …' : 'Spracherkennung wird gestartet …');
    capture.timer = setTimeout(stopCapture, maxRecordingMs);
    capture.startNotice = setTimeout(() => {
      if (active === capture) note(ui, 'Der Start dauert länger. Prüfe, ob der Browser nach der Mikrofonberechtigung fragt.');
    }, 9000);
    if (record) recordAudio(capture);
    else startRecognition(capture);
  }

  const icons = {
    record: '<circle cx="12" cy="12" r="6" fill="#b42332" stroke="none"/>',
    dictate: '<rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-3 0h6"/>',
    pause: '<path class="answer-pause-icon" d="M9 5v14m6-14v14"/><path class="answer-resume-icon" d="m8 5 12 7-12 7z" fill="currentColor" stroke="none"/>',
    play: '<path d="m8 5 12 7-12 7z" fill="currentColor" stroke="none"/>',
    accept: '<path d="m5 12 4 4L19 6"/>',
    convert: '<path d="M6 3h9l4 4v14H6zM14 3v5h5M9 12h7m-7 4h7"/>',
    remove: '<path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/>'
  };

  function voiceButton(action, label, className = '') {
    return '<button type="button" class="btn '+className+'" data-voice="'+action+'">'+
      '<svg class="answer-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'+
      icons[action]+(action === 'record' || action === 'dictate' ? '<rect class="answer-stop" x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>' : '')+
      '</svg><span>'+label+'</span></button>';
  }

  function previewEditor(kind, label) {
    return '<div class="answer-transcript" data-preview="'+kind+'" role="group" aria-label="'+label+'" hidden>'+
      '<label>'+label+'<textarea rows="3"></textarea></label>'+
      voiceButton('accept', 'Übernehmen', 'answer-accept')+'</div>';
  }

  function configure(field) {
    const search = field.matches('input[type="search"]');
    const key = field.dataset.answer || field.dataset.voiceReply;
    if (field.dataset.answerReady) return;
    const tools = document.createElement('div');
    const ui = {key, field, tools, search, audioBusy: false, previousAnswer: field.closest('[data-previous-answer]')};
    tools.className = search ? 'answer-tools answer-search-tools' : 'answer-tools answer-editor-tools';
    const dictate = voiceButton('dictate', 'Diktieren');
    const status = '<p class="answer-status" role="status"></p>';
    tools.innerHTML = search ? status + dictate :
      '<div class="answer-bar"><div class="answer-actions" role="group" aria-label="Spracheingabe">'+
        voiceButton('record', 'Aufnehmen')+dictate+'</div>'+
        '<details class="answer-note"><summary aria-label="Mikrofonhilfe" title="Mikrofonhilfe"><span aria-hidden="true">?</span></summary>'+
        '<div class="answer-help"><strong>Mikrofon und Audio</strong>'+
        '<p>Aufnahmen werden nach dem Beenden gespeichert und sind bis zu zehn Minuten lang. „In Text umwandeln“ erstellt eine bearbeitbare Vorschau auf diesem Gerät. Beim ersten Mal lädt der Browser Sprachdateien (rund 66 MB).</p>'+
        '<p>„Diktieren“ erkennt Sprache live. Mit „Übernehmen“ fügst du den Text zur Antwort hinzu. Der Browser kann für das Diktat einen externen Dienst verwenden. Nutze fiktive Angaben.</p>'+
        (!canTranscribe ? '<p>Die Umwandlung von Aufnahmen in Text ist in diesem Browser nicht verfügbar.</p>' : '')+
        (field.dataset.voiceReply ? '<p>Beim Veröffentlichen wird der Text aus dem Antwortfeld gesendet.</p>' : '')+'</div></details></div>'+
      '<div class="answer-capture" hidden><span class="answer-clock" aria-hidden="true">0:00</span>'+voiceButton('pause', 'Pausieren')+'</div>'+
       '<div class="answer-media" hidden><audio controls preload="none" hidden aria-label="Deine Sprachaufnahme"></audio>'+
         '<div class="answer-media-actions">'+voiceButton('play', 'Anhören')+
         voiceButton('convert', 'In Text umwandeln', 'answer-convert')+
        voiceButton('remove', 'Löschen', 'answer-remove')+'</div></div>'+
       status+'<p class="answer-live" hidden></p>'+
       previewEditor('dictation', 'Textvorschau Diktat')+
       previewEditor('recording', 'Textvorschau Aufnahme');
    for (const button of tools.querySelectorAll('[data-voice]:not([data-voice="accept"])')) ui[button.dataset.voice] = button;
    ui.status = tools.querySelector('[role="status"]');
    ui.dictate.onclick = () => startCapture(ui, 'dictate');
    field.dataset.answerReady = 'true';
    field.after(tools);
    if (search) {
      refreshButtons(ui);
      if (!Speech) tools.hidden = true;
      return;
    }
    field.classList.add('answer-editor-field');
    ui.player = tools.querySelector('audio');
    ui.media = tools.querySelector('.answer-media');
    ui.captureBar = tools.querySelector('.answer-capture');
    ui.clock = tools.querySelector('.answer-clock');
    ui.live = tools.querySelector('.answer-live');
    ui.previews = {};
    for (const group of tools.querySelectorAll('[data-preview]')) {
      const kind = group.dataset.preview;
      const preview = group.querySelector('textarea');
      const accept = group.querySelector('[data-voice="accept"]');
      ui.previews[kind] = {group, field: preview, accept};
      preview.oninput = () => {
        if (!savePreview(ui, kind, preview.value)) note(ui, 'Die Vorschau konnte nicht auf diesem Gerät gespeichert werden.');
        refreshButtons(ui);
      };
      accept.onclick = () => takeTranscript(ui, kind);
    }
    if (field.dataset.answer) {
      const draft = state.answerDrafts?.[key];
      if (draft) field.value = draft.text;
      field.maxLength = 16000;
      field.addEventListener('input', () => saveDraft(ui));
    }
    ui.record.onclick = () => startCapture(ui, 'record');
    ui.pause.onclick = () => pauseRecording(ui);
    ui.play.onclick = () => playAudio(ui);
    ui.convert.onclick = () => transcribeAudio(ui);
    ui.remove.onclick = async () => {
      if (!owner || active?.ui === ui || !confirm('Diese Sprachaufnahme löschen?')) return;
      ui.audioBusy = true;
      refreshButtons(ui);
      try {
        await updateLocalAudio({user:owner, key, blob:null, pending:true, version:crypto.randomUUID()});
      } catch {
        note(ui, 'Aufnahme konnte nicht gelöscht werden.');
      } finally {
        ui.audioBusy = false;
        refreshButtons(ui);
      }
    };
    if (!canRecord && !Speech) note(ui, 'Aufnehmen und Diktieren sind in diesem Browser nicht verfügbar.');
    else if (!canRecord) note(ui, 'Aufnehmen ist in diesem Browser nicht verfügbar.');
    else if (!Speech) note(ui, 'Diktieren ist in diesem Browser nicht verfügbar.');
    fields.set(key, ui);
    restorePreviews(ui);
    refreshAudio(ui);
  }

  function scan() {
    for (const [key, ui] of fields) {
      if (!ui.field.isConnected) {
        detachPlayback(ui);
        fields.delete(key);
      }
    }
    if (active && !active.ui.field.isConnected) {
      if (active.mode === 'dictate') closeDictation(active);
      else stopCapture();
    }
    if (transcription && !transcription.ui.field.isConnected) cancelTranscription();
    if (!owner) return;
    content.querySelectorAll(answerSelector+', input[type="search"]').forEach(configure);
  }

  function refreshDrafts() {
    for (const ui of fields.values()) {
      if (!ui.field.dataset.answer) continue;
      const draft = state.answerDrafts?.[ui.key];
      if (draft && document.activeElement !== ui.field) ui.field.value = draft.text;
      refreshPreviousAnswer(ui);
    }
  }

  window.voiceAnswers = {setOwner, refreshDrafts, syncAudio, stopCapture};
  new MutationObserver(records => {
    if (records.some(record => record.addedNodes.length || record.removedNodes.length)) scan();
  }).observe(content, {childList:true, subtree:true});
  window.addEventListener('online', syncAudio);
  window.addEventListener('pagehide', () => {
    if (active?.mode === 'dictate') closeDictation(active);
    else stopCapture();
    if (transcription) note(transcription.ui, 'Umwandlung unterbrochen. Du kannst sie erneut starten.');
    cancelTranscription();
    closeTranscriptionWorker();
  });
  // Android can briefly hide the page while the system microphone prompt is open.
  // A document exit still stops capture via the pagehide handler above.
  document.addEventListener('visibilitychange', () => {if(!document.hidden)syncAudio();});
})();
