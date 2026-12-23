import { handleProxy } from '../lib/proxy.js';

export default {
  fetch(request, env) {
    if (new URL(request.url).pathname === '/api/proxy') return handleProxy(request, env);
    return env.ASSETS.fetch(request);
  },
};
