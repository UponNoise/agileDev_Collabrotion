import { writeFileSync } from 'node:fs';
import { renderAgentGuide } from '../src/guide.js';

writeFileSync(new URL('../docs/agent-guide.md', import.meta.url), renderAgentGuide());
