import {execFileSync} from 'node:child_process';
import test from 'node:test';

test('Android farm developer-key setup preserves private state and refuses unsafe boundaries', () => {
  execFileSync('python3', ['-B', '-m', 'unittest', 'discover', '-s', 'acceptance', '-p', 'test_android_expo_key_commands.py'], {stdio: 'pipe'});
});
