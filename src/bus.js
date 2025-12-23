// Simple in-memory SSE bus (one Node process).
const clients = new Set();

export function addClient(res) { clients.add(res); }
export function removeClient(res) { clients.delete(res); }

export function broadcast(eventName, payload) {
  const data = JSON.stringify(payload);
  for (const res of clients) {
    try {
      res.write(`event: ${eventName}\n`);
      res.write(`data: ${data}\n\n`);
    } catch (_) {
      clients.delete(res);
    }
  }
}
