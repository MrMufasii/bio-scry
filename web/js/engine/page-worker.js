// Firefox and Safari only: a tool's thread, as a worker the page started for a
// tool host (see tool-host.js, "Threads outside Chromium"). The page sends the
// tool's script URL and one end of a message channel to the host; from then on
// the channel stands in for the worker's own messages, so the tool's script runs
// unchanged.
self.onmessage = async (e) => {
  const { url, port } = e.data;
  // Safari: no Atomics.waitAsync for the tool (it misses wake-ups; see tool-host.js)
  if (!/\bFirefox\//.test(navigator.userAgent)) Atomics.waitAsync = undefined;
  self.onmessage = null;
  const early = [];
  let loaded = false;
  const deliver = (ev) => {
    if (loaded && typeof self.onmessage === "function") self.onmessage(ev);
    else early.push(ev);
  };
  port.onmessage = deliver;
  self.postMessage = (message, transfer) => port.postMessage(message, transfer || []);
  try {
    await import(url); // (sets self.onmessage, as it would in a worker of its own)
  } catch (err) {
    setTimeout(() => { throw err; }); // reaches the page as this worker's error
    return;
  }
  loaded = true;
  for (const ev of early.splice(0)) deliver(ev);
};
