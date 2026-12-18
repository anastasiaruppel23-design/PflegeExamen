/* Only the action is submitted, using the public key, never the learner's session. */
(() => {
  const validActions = new Set(['oral_start', 'oral_finish', 'quiz_start', 'quiz_finish']);
  function record(action) {
    if (!validActions.has(action) || !navigator.onLine || !cloudConfigured()) return;
    const {url, anonKey} = window.PFLEGEFOKUS_CLOUD;
    const headers = {apikey: anonKey, 'Content-Type': 'application/json'};
    if (anonKey.startsWith('eyJ')) headers.Authorization = 'Bearer ' + anonKey;
    fetch(new URL('/rest/v1/rpc/pf_record_learning_action', url), {
      method: 'POST', headers, body: JSON.stringify({p_action: action}),
      credentials: 'omit', cache: 'no-store', keepalive: true
    }).catch(() => {});
  }

  async function mountOwnerOverview(section) {
    if (!section || !cloudClient || !hasLearningAccess()) return;
    const owner = cloudUser.id;
    function stillHere() {
      return section.isConnected && hasLearningAccess() && cloudUser.id === owner;
    }
    try {
      const {data, error} = await cloudClient.rpc('pf_owner_learning_summary');
      if (!stillHere() || error || !data || typeof data !== 'object') return;
      const count = key => (Number.isSafeInteger(data[key]) && data[key] >= 0 ? data[key] : 0).toLocaleString('de-DE');
      section.innerHTML = `<h2 id="ownerLearningTitle">Lernaktivität · nur für dich</h2>
        <p>Übungen, nicht Personen. Gezählt wird erst seit Einführung dieser Übersicht.</p>
        <div class="grid">
          ${[['all','Seit Beginn der Erfassung'], [7,'Letzte 7 Tage'], [30,'Letzte 30 Tage']].map(([days, label]) => `<div class="card">
            <h3>${label}</h3>
            <p><strong>Mündliche 90-Sekunden-Übung</strong><br>${count('oral_start_'+days)} gestartet · ${count('oral_finish_'+days)} Timer abgelaufen</p>
            <p><strong>Basisquiz</strong><br>${count('quiz_start_'+days)} gestartet · ${count('quiz_finish_'+days)} abgeschlossen</p>
          </div>`).join('')}
        </div>
        <p class="muted">Online-Aktivität mit und ohne Konto. Offline-Übungen fehlen. Ein abgelaufener Timer zeigt nicht, ob jemand laut gesprochen hat.</p>
        <button class="btn" type="button" data-refresh-activity>Zahlen aktualisieren</button>`;
      section.querySelector('[data-refresh-activity]').addEventListener('click', () => mountOwnerOverview(section));
      section.hidden = false;
    } catch { /* Analytics must not interrupt account or study use. */ }
  }

  window.learningActivity = {record, mountOwnerOverview};
})();
