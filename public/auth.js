// Talks to the login routes on our own server
async function call(path, body) {
  const res = await fetch(path, body === undefined ? {} :
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const reply = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(reply.error || 'That did not work. Try again.');
  return reply;
}
export const getUser = async () => (await call('/api/me')).user;
export const login = async (email, password) => (await call('/api/login', { email, password })).user;
export const signup = async (email, password, name) => (await call('/api/signup', { email, password, name })).user;
export const logout = () => call('/api/logout', {});
