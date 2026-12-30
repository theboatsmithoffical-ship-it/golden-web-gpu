// Enable the repository git hooks (.githooks/pre-commit).
import { execFileSync } from 'node:child_process';

execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { stdio: 'inherit' });
console.log('Git hooks enabled: .githooks/pre-commit');
