import { handleProxy } from '../lib/proxy.js';

export default {
  fetch(request) {
    return handleProxy(request, process.env);
  },
};
