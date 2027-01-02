// Entry point: node backend/server.js
import { fileURLToPath } from 'node:url';
import { loadConfig, validateConfig, configWarnings } from './src/config.js';
import { createLlm } from './src/llm.js';
import { createWikipediaLookup } from './src/references.js';
import { createApp } from './src/app.js';

// Optional backend/.env (Node ≥ 20.12). Real environment variables win over the file.
try {
  process.loadEnvFile?.(fileURLToPath(new URL('./.env', import.meta.url)));
} catch {
  /* no .env file: fine */
}

const config = loadConfig();
const problems = validateConfig(config);
if (problems.length) {
  console.error(`Cannot start:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}

for (const warning of configWarnings(config)) console.warn(`WARNING: ${warning}`);

const llm = createLlm(config);
const lookup = config.wikipediaLookup ? createWikipediaLookup() : null;
const server = createApp({ config, llm, lookup });

server.listen(config.port, config.host, () => {
  console.log(`Article Context backend listening on http://${config.host}:${config.port}`);
  console.log(`  provider: ${llm.provider} (${llm.model}) | auth: ${config.accessToken ? 'token required' : 'none'} | wikipedia refs: ${lookup ? 'on' : 'off'}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
