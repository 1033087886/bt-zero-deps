'use strict';

const PROXY_KEYS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
];

function disableProxyEnv() {
  const removed = [];
  for (const key of PROXY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(process.env, key) && process.env[key]) {
      removed.push(key);
    }
    delete process.env[key];
  }
  return removed;
}

module.exports = {
  disableProxyEnv,
  PROXY_KEYS,
};
