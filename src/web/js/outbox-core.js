// Offline outbox: new entries (with their photos) are stored on the phone
// first and uploaded when there's signal. A classic script, not a module, so
// the service worker can importScripts() it for Android background sync; the
// page loads it with a plain <script>. Exposes self.HLOutbox.
//
// Record: { clientId, savedAt, body, photos: [{ clientId, blob, serverId, takenAt }],
//           state: 'waiting' | 'error', error, tries }
// The server treats clientId as an idempotency key for entries and photos, so
// any upload can be retried without creating duplicates.
(function (g) {
  'use strict';
  var DB = 'hl-outbox', STORE = 'entries', CHANNEL = 'hl-outbox';
  // v2: 'upgrades' holds full-size photos to send later (sent small on a weak
  // signal), 'meta' the last measured upload speed.
  var UPGRADES = 'upgrades', META = 'meta';
  var OPEN_MS = 5000;                 // opening the database: longer means something is blocking it
  var EDIT_HOLD_MS = 15 * 60e3;       // an entry open for editing isn't uploaded (unless the app died mid-edit)
  var WEAK_KBPS = 300;                 // below this, upload the smaller copy first
  var RATE_FRESH_MS = 60 * 60e3;       // a measured speed counts for an hour
  var RETRY_UNKNOWN_MS = 30 * 60e3;    // with no speed to go on, try an upgrade at most this often
  var dbp = null, running = null;
  var chan = 'BroadcastChannel' in g ? new BroadcastChannel(CHANNEL) : null;

  function open() {
    if (!dbp) {
      dbp = new Promise(function (resolve, reject) {
        var r = indexedDB.open(DB, 2);
        r.onupgradeneeded = function () {
          var names = r.result.objectStoreNames;
          if (!names.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: 'clientId' });
          if (!names.contains(UPGRADES)) r.result.createObjectStore(UPGRADES, { keyPath: 'id' });
          if (!names.contains(META)) r.result.createObjectStore(META, { keyPath: 'k' });
        };
        // An older Hunt Log tab (or worker) holding the database open can block
        // the open forever ("blocked"); give up after OPEN_MS rather than hang.
        var timedOut = false;
        var timer = setTimeout(function () {
          timedOut = true; dbp = null;
          reject(new Error('phone storage is busy; close other Hunt Log tabs or windows'));
        }, OPEN_MS);
        r.onsuccess = function () {
          clearTimeout(timer);
          var db = r.result;
          if (timedOut) { db.close(); return; }
          // Let a newer version of the app take over instead of blocking it.
          db.onversionchange = function () { db.close(); dbp = null; };
          resolve(db);
        };
        r.onerror = function () { clearTimeout(timer); dbp = null; reject(r.error || new Error('phone storage unavailable')); };
      });
    }
    return dbp;
  }
  function done(t) {
    return new Promise(function (resolve, reject) {
      t.oncomplete = function () { resolve(); };
      // WebKit can abort with no error object (e.g. a Blob it won't store).
      t.onerror = t.onabort = function () { reject(t.error || new Error('The phone refused to store it.')); };
    });
  }
  // Photos are stored as plain bytes, not Blobs: some WebKit setups (private
  // browsing, older iOS) can't keep a Blob in IndexedDB, and bytes work everywhere.
  function pack(b) {
    if (!b || typeof Blob === 'undefined' || !(b instanceof Blob)) return Promise.resolve(b);
    return b.arrayBuffer().then(function (buf) { return { bytes: buf, type: b.type || 'image/jpeg' }; });
  }
  function unpack(b) { return b && b.bytes ? new Blob([b.bytes], { type: b.type }) : b; }
  function packRec(rec) {
    return Promise.all(rec.photos.map(function (p) {
      return Promise.all([pack(p.blob), pack(p.small)]).then(function (v) { return Object.assign({}, p, { blob: v[0], small: v[1] }); });
    })).then(function (photos) { return Object.assign({}, rec, { photos: photos }); });
  }
  function unpackRec(rec) {
    rec.photos.forEach(function (p) { p.blob = unpack(p.blob); p.small = unpack(p.small); });
    return rec;
  }
  function all() {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var r = db.transaction(STORE).objectStore(STORE).getAll();
        r.onsuccess = function () { resolve(r.result.map(unpackRec).sort(function (a, b) { return a.savedAt - b.savedAt; })); };
        r.onerror = function () { reject(r.error); };
      });
    });
  }
  function put(rec) {
    return Promise.all([open(), packRec(rec)]).then(function (v) { var t = v[0].transaction(STORE, 'readwrite'); t.objectStore(STORE).put(v[1]); return done(t); });
  }
  function remove(clientId) {
    return open().then(function (db) { var t = db.transaction(STORE, 'readwrite'); t.objectStore(STORE).delete(clientId); return done(t); });
  }
  function announce(msg) {
    if (chan) chan.postMessage(msg);
    if (g.HLOutbox.onmessage) g.HLOutbox.onmessage(msg);
  }
  function uuid() {
    if (g.crypto && g.crypto.randomUUID) return g.crypto.randomUUID();
    var b = new Uint8Array(16); g.crypto.getRandomValues(b);
    return Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
  }

  // Thrown for "no signal / server unreachable": stop and try again later.
  function Offline(msg) { this.message = msg; }

  // fetch with a deadline. On one bar a connection can stay open with nothing
  // getting through; without a limit the outbox would wait on it forever.
  function timedFetch(url, opt, ms) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl && setTimeout(function () { ctl.abort(); }, ms);
    if (ctl) opt.signal = ctl.signal;
    return fetch(url, opt).then(function (res) { clearTimeout(timer); return res; },
      function (err) { clearTimeout(timer); throw err; });
  }
  // Time allowed for an upload: 30 s plus the bytes at 16 kbit/s, so a slow
  // but moving upload finishes while a dead one is given up on.
  function uploadMs(bytes) { return 30e3 + (bytes || 0) / 2; }

  function errorText(res) {
    return res.json().then(function (d) { return (d && d.error) || ('Upload refused (' + res.status + ').'); },
      function () { return 'Upload refused (' + res.status + ').'; });
  }

  // --- weak signal: small copy first, full size later ---------------------------
  function getMeta(k) {
    return open().then(function (db) {
      return new Promise(function (resolve) {
        var r = db.transaction(META).objectStore(META).get(k);
        r.onsuccess = function () { resolve(r.result ? r.result.v : null); };
        r.onerror = function () { resolve(null); };
      });
    });
  }
  function setMeta(k, v) {
    return open().then(function (db) { var t = db.transaction(META, 'readwrite'); t.objectStore(META).put({ k: k, v: v }); return done(t); });
  }
  // Upload speed of a finished upload, in kbit/s; small uploads say little.
  function noteRate(bytes, ms) {
    if (!(bytes > 50e3) || !(ms > 0)) return Promise.resolve();
    return setMeta('upload', { kbps: (bytes * 8) / ms, at: Date.now() }).catch(function () {});
  }
  function connection() { return g.navigator && g.navigator.connection; }
  // Weak: the browser says 2G/3G or Data Saver (Chrome, Android), or the last
  // upload within the hour ran under WEAK_KBPS (the only clue on iPhone).
  function weakSignal() {
    var c = connection();
    if (c && (c.saveData || /^(slow-2g|2g|3g)$/.test(c.effectiveType || ''))) return Promise.resolve(true);
    if (c && c.effectiveType === '4g') return Promise.resolve(false);
    return getMeta('upload').then(function (m) {
      return !!(m && Date.now() - m.at < RATE_FRESH_MS && m.kbps < WEAK_KBPS);
    }).catch(function () { return false; });
  }
  function queueUpgrade(id, blob) {
    if (!id || !blob) return Promise.resolve();
    return Promise.all([open(), pack(blob)]).then(function (v) { var t = v[0].transaction(UPGRADES, 'readwrite'); t.objectStore(UPGRADES).put({ id: id, blob: v[1], at: Date.now() }); return done(t); })
      .catch(function () {});
  }
  function pendingUpgrades() {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var r = db.transaction(UPGRADES).objectStore(UPGRADES).getAll();
        r.onsuccess = function () { resolve(r.result.map(function (u) { u.blob = unpack(u.blob); return u; })); };
        r.onerror = function () { reject(r.error); };
      });
    });
  }
  function dropUpgrade(id) {
    return open().then(function (db) { var t = db.transaction(UPGRADES, 'readwrite'); t.objectStore(UPGRADES).delete(id); return done(t); });
  }
  // Send waiting full-size photos while the signal is good. Without the
  // browser's connection type (iPhone), try when the last upload was fast, or
  // at most every RETRY_UNKNOWN_MS; each attempt measures the speed, and a
  // slow one stops the run.
  var upgrading = null;
  function runUpgrades() {
    if (upgrading) return upgrading;
    upgrading = (async function () {
      var list = await pendingUpgrades().catch(function () { return []; });
      if (!list.length || (g.navigator && g.navigator.onLine === false)) return 0;
      var c = connection(), m = await getMeta('upload').catch(function () { return null; });
      var fresh = m && Date.now() - m.at < RATE_FRESH_MS;
      if (c && c.effectiveType) {
        if (await weakSignal()) return 0;
      } else if (fresh ? m.kbps < WEAK_KBPS : Date.now() - ((await getMeta('upgradeTry')) || 0) < RETRY_UNKNOWN_MS) {
        return 0;
      }
      await setMeta('upgradeTry', Date.now()).catch(function () {});
      var sent = 0;
      for (var i = 0; i < list.length; i++) {
        var u = list[i], fd = new FormData(), t0 = Date.now();
        fd.append('photo', u.blob, 'photo.jpg');
        var res = await timedFetch('/api/photos/' + encodeURIComponent(u.id) + '/full', { method: 'POST', body: fd, credentials: 'same-origin' }, 120e3)
          .catch(function () { return null; });
        if (!res) { await noteRate(u.blob.size, 120e3); break; }               // timed out or no signal: slow
        if (res.ok) { await noteRate(u.blob.size, Date.now() - t0); await dropUpgrade(u.id); sent++; }
        else if (res.status === 404 || res.status === 422) await dropUpgrade(u.id); // photo deleted, or not the same picture
        else break;                                                            // logged out or server trouble: later
        if (await weakSignal()) break;
      }
      if (sent) announce({ type: 'upgraded', count: sent });
      return sent;
    })().finally(function () { upgrading = null; });
    return upgrading;
  }

  // On a weak signal an outbox photo goes up as its smaller copy; the full one waits for good signal.
  async function uploadPhoto(p) {
    var weak = p.small ? await weakSignal() : false;
    var blob = weak ? p.small : p.blob, t0 = Date.now();
    var ref = await uploadBlob(p, blob).catch(async function (e) {
      // Gave up after a long wait: the link is slow, so next time send the small copy first.
      if (e instanceof Offline && Date.now() - t0 > 20e3) await noteRate(blob.size, uploadMs(blob.size));
      throw e;
    });
    await noteRate(blob.size, Date.now() - t0);
    if (weak) await queueUpgrade(ref.id, p.blob);
    return ref;
  }

  function uploadBlob(p, blob) {
    var fd = new FormData();
    fd.append('photo', blob, 'photo.jpg');
    fd.append('clientId', p.clientId);
    if (p.takenAt) fd.append('takenAt', p.takenAt);
    return timedFetch('/api/photos', { method: 'POST', body: fd, credentials: 'same-origin' }, uploadMs(blob && blob.size)).then(function (res) {
      if (res.ok) return res.json();
      if (res.status === 401) throw new Offline('Log in again to upload.');
      if (res.status >= 500) throw new Offline('The server is having trouble; will retry.');
      return errorText(res).then(function (t) { var e = new Error(t); e.permanent = true; throw e; });
    }, function () { throw new Offline('Waiting for signal.'); });
  }

  function postEntry(rec) {
    var body = Object.assign({}, rec.body, { clientId: rec.clientId, photoIds: rec.photos.map(function (p) { return p.serverId; }) });
    return timedFetch('/api/hunts', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body),
    }, 45e3).then(function (res) {
      if (res.ok) return res.json();
      if (res.status === 401) throw new Offline('Log in again to upload.');
      if (res.status >= 500) throw new Offline('The server is having trouble; will retry.');
      return errorText(res).then(function (t) { var e = new Error(t); e.permanent = true; throw e; });
    }, function () { throw new Offline('Waiting for signal.'); });
  }

  async function syncOne(rec) {
    for (var i = 0; i < rec.photos.length; i++) {
      var p = rec.photos[i];
      if (!p.serverId) {
        p.serverId = (await uploadPhoto(p)).id;
        await put(rec); // remember progress: a later run skips this photo
      }
    }
    try {
      return await postEntry(rec);
    } catch (e) {
      // Photos uploaded long ago may have been cleared by the server; upload them again once.
      if (e.permanent && /photo is missing/i.test(e.message)) {
        rec.photos.forEach(function (p) { p.serverId = null; });
        await put(rec);
        for (var j = 0; j < rec.photos.length; j++) { rec.photos[j].serverId = (await uploadPhoto(rec.photos[j])).id; }
        await put(rec);
        return await postEntry(rec);
      }
      throw e;
    }
  }

  // Upload everything waiting, oldest first. Stops at the first sign of no
  // signal; entries the server refuses are marked and skipped until retried.
  function sync() {
    if (running) return running;
    var work = async function () {
      var uploaded = [], status = 'ok';
      var recs = await all();
      for (var i = 0; i < recs.length; i++) {
        var rec = recs[i];
        if (rec.state === 'error') continue;
        if (rec.state === 'editing' && Date.now() - (rec.editingAt || 0) < EDIT_HOLD_MS) continue; // open in the form
        try {
          var hunt = await syncOne(rec);
          await remove(rec.clientId);
          uploaded.push({ clientId: rec.clientId, hunt: hunt });
          announce({ type: 'uploaded', clientId: rec.clientId, huntId: hunt.id });
        } catch (e) {
          if (e instanceof Offline) {
            rec.tries = (rec.tries || 0) + 1; rec.error = e.message; await put(rec);
            status = 'offline';
            break;
          }
          rec.state = 'error'; rec.error = e.message || String(e); await put(rec);
          announce({ type: 'failed', clientId: rec.clientId, error: rec.error });
        }
      }
      announce({ type: 'synced', status: status, remaining: (await all()).length });
      return { uploaded: uploaded, status: status };
    };
    var locked = g.navigator && g.navigator.locks
      ? g.navigator.locks.request('hl-outbox', work) // one uploader across tabs and the service worker
      : work();
    running = locked.finally(function () { running = null; });
    return running;
  }

  g.HLOutbox = {
    weakSignal: weakSignal,
    noteRate: noteRate,
    queueUpgrade: queueUpgrade,
    runUpgrades: runUpgrades,
    all: all, put: put, remove: remove, sync: sync, uuid: uuid, onmessage: null,
    channel: CHANNEL,
    // Ask the browser to upload in the background when signal returns (Chrome/Android).
    requestBackgroundSync: function () {
      if (!('serviceWorker' in navigator)) return Promise.resolve();
      return navigator.serviceWorker.ready.then(function (reg) {
        if (reg.sync) return reg.sync.register('hl-outbox').catch(function () {});
      });
    },
    // Open a waiting entry for editing: marked so no upload sends the old
    // version meanwhile. Taken under the outbox lock, so an upload already
    // running finishes first. Resolves to the record, or null if it has gone up.
    claim: function (clientId) {
      var work = async function () {
        var rec = (await all()).find(function (r) { return r.clientId === clientId; });
        if (!rec) return null;
        rec.state = 'editing'; rec.editingAt = Date.now(); rec.error = '';
        await put(rec);
        return rec;
      };
      return g.navigator && g.navigator.locks ? g.navigator.locks.request('hl-outbox', work) : work();
    },
    // Editing ended without saving: back in line for upload.
    release: async function (clientId) {
      var rec = (await all()).find(function (r) { return r.clientId === clientId; });
      if (rec && rec.state === 'editing') { rec.state = 'waiting'; await put(rec); }
    },
    retry: async function (clientId) {
      var recs = await all();
      var rec = recs.find(function (r) { return r.clientId === clientId; });
      if (rec) { rec.state = 'waiting'; rec.error = ''; await put(rec); }
      return sync();
    },
  };
})(self);
