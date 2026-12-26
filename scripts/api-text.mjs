// Write public/api.txt (the plain-text API reference) and public/llms.txt before a build, so agents can fetch them.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { referenceFromHtml } from '../src/api-text.js';
import { GLOBALS, METHODS } from '../src/api-catalog.js';
mkdirSync('public', { recursive: true });
writeFileSync('public/api.txt', referenceFromHtml(readFileSync('api.html', 'utf8')) + '\n');
// The editor completion entries for apps that are not the web one (the iOS and macOS editors read this).
writeFileSync('public/api-catalog.json', JSON.stringify({ globals: GLOBALS, methods: METHODS }, null, 1) + '\n');
writeFileSync('public/llms.txt', `# NabuCAD

> Free, browser-based, code-driven CAD for 3D printing: a short JavaScript script is the model, built on the Manifold kernel. Exports watertight STL and 3MF.

- App: https://belteshazzar.github.io/NabuCAD/
- API reference (plain text, complete): https://belteshazzar.github.io/NabuCAD/api.txt
- API reference (HTML): https://belteshazzar.github.io/NabuCAD/api.html
- Source and README: https://github.com/belteshazzar/NabuCAD
- Shared-shape catalogue: https://belteshazzar.github.io/NabuCAD-catalog/ (index.json lists packages; packages/<name>.temen downloads one)
- Product site: https://belteshazzar.github.io/NabuCAD-web/

## Working with it from a terminal or an agent

- \`npx nabucad api\` prints the API reference; \`api <section or function>\` one part of it; \`api --list\` the headings. \`npx nabucad eval "<expression>"\` evaluates one line with the API. \`npx nabucad test <folder>\` builds every model found and fails on errors or failed asserts.
- \`npx nabucad model.js -o model.stl --png model.png --views all\` builds a script (imports resolved from its folder), writes STL or 3MF, and renders labelled views to check; \`--section y=5\` cuts it open.
- \`npx nabucad model.js --plate prusa-mk4\` checks the model fits a build plate (exit code 2 if not); \`--check\` flags overhangs, unsupported islands and thin walls (exit code 3); \`--report report.json\` writes everything as JSON.
- \`npx nabucad add <package>\` vendors a catalogue shape into a project.
- Scripts are plain JavaScript: units are millimetres, Y is up, the build plate is y = 0, +Z is the front. Return a shape, an array, or an object of named parts.
- The repository's AGENTS.md and .claude/skills/nabucad/SKILL.md describe the conventions and the build-check loop.
`);
console.log('wrote public/api.txt, public/api-catalog.json and public/llms.txt');
