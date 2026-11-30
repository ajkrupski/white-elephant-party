import { handleApi } from './api.mjs';
import { D1Store } from './store.mjs';

export default {
  async fetch(request, env, ctx) {
    const response = await handleApi(request, { store: env.DB ? new D1Store(env.DB) : null, env });
    if (response) return response;
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404 });
  },
};
