import { atomicJson, readJson } from './files.mjs';

// Generated artifact metadata can contain the complete (up to 200,000-file)
// snapshot inventory. It has a separate bounded budget from project settings
// and externally supplied JSON; schema and all source records stay unchanged.
export const maxArtifactJsonBytes = 64 * 1024 * 1024;
export const readArtifactJson = file => readJson(file, { maxBytes: maxArtifactJsonBytes });
export const atomicArtifactJson = (file, value) => atomicJson(file, value, { maxBytes: maxArtifactJsonBytes });
