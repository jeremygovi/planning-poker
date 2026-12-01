import { appendFileSync } from 'node:fs';
import { env } from 'node:process';
import semanticRelease from 'semantic-release';

const result = await semanticRelease({ dryRun: true });
if (result && env.GITHUB_OUTPUT) {
  appendFileSync(env.GITHUB_OUTPUT, `version=${result.nextRelease.version}\n`);
}
