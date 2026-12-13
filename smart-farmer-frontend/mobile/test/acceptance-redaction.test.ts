import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,mkdirSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

test('retained join receipts distinguish no request and reject private or out-of-phase text', () => {
  const source = readFileSync('acceptance/onesa/device.sh', 'utf8');
  const filter = source.match(/awk -v from="\$portal_log_start" '([^']*ONESA_DEVICE_JOIN[^']*)'/)?.[1];
  assert.ok(filter);
  const secret = 'private-invitation-value';
  const run = (lines: string[]) => execFileSync('awk', ['-v','from=1',filter], {input:lines.join('\n')+'\n',encoding:'utf8'});
  const ignored = [
    'ONESA_DEVICE_JOIN request',
    'prefix ONESA_DEVICE_JOIN request', 'ONESA_DEVICE_JOIN request ' + secret,
    'ONESA_DEVICE_JOIN input admin true ' + secret, 'ONESA_DEVICE_JOIN input owner true',
    'ONESA_DEVICE_JOIN input admin ' + secret, 'ONESA_DEVICE_JOIN response 201 ' + secret,
    'ONESA_DEVICE_JOIN response 99', 'ONESA_DEVICE_JOIN response 600', secret,
  ];
  assert.equal(run(ignored), 'ONESA_DEVICE_JOIN request-observed false\n');
  assert.equal(run([...ignored, 'ONESA_DEVICE_JOIN request', 'ONESA_DEVICE_JOIN input admin false',
    'ONESA_DEVICE_JOIN response 400']), 'ONESA_DEVICE_JOIN request\nONESA_DEVICE_JOIN input admin false\nONESA_DEVICE_JOIN response 400\nONESA_DEVICE_JOIN request-observed true\n');
  const bounded = run(['old phase', ...Array(1000).fill('ONESA_DEVICE_JOIN request')]);
  assert.equal(bounded.split('\n').length, 67);
  assert.ok(bounded.endsWith('ONESA_DEVICE_JOIN receipt-limit-reached\nONESA_DEVICE_JOIN request-observed true\n'));
  assert.equal(bounded.includes(secret), false);
});

test('issuer error diagnostics recognize only exact pinned connection failures', async () => {
  const {authorizeErrorCategory} = await import('../../../scripts/device-fixture/authorize-error.mjs');
  assert.equal(authorizeErrorCategory(new Error('timeout exceeded when trying to connect')), 'database-connect-timeout');
  assert.equal(authorizeErrorCategory(new Error('Connection terminated due to connection timeout')), 'database-connect-timeout');
  assert.equal(authorizeErrorCategory(new Error('Connection terminated unexpectedly')), 'database-connection-terminated');
  assert.equal(authorizeErrorCategory(new Error('Connection terminated')), 'database-connection-terminated');
  const existingCodes = {
    ECONNRESET: 'connection-reset', ECONNREFUSED: 'connection-refused', ETIMEDOUT: 'connection-timeout',
    '53300': 'database-capacity', '57014': 'database-statement-cancelled', '57P01': 'database-shutdown',
  };
  for (const [code, category] of Object.entries(existingCodes)) {
    assert.equal(authorizeErrorCategory({code, message: 'private database detail'}), category);
  }
});

test('issuer error diagnostics reject near matches and never inspect private stacks or causes', async () => {
  const {authorizeErrorCategory} = await import('../../../scripts/device-fixture/authorize-error.mjs');
  const secret = 'private-password-callback-and-database-detail';
  for (const message of [
    'Connection terminated due to connection timeout ' + secret,
    secret + ' Connection terminated unexpectedly',
    'Connection terminated\n' + secret,
    'connection terminated', 'Connection terminated ', ' Connection terminated', secret,
  ]) {
    const error = {
      code: secret, message,
      get stack() { return assert.fail('private stack must not be inspected'); },
      get cause() { return assert.fail('private cause must not be inspected'); },
    };
    assert.equal(authorizeErrorCategory(error), 'unexpected');
  }
  for (const code of ['ECONNRESET ' + secret, ' ' + '57014', '57P01\n' + secret]) {
    assert.equal(authorizeErrorCategory({code, message: secret}), 'unexpected');
  }
  assert.equal(authorizeErrorCategory({code: secret, message: secret, cause: {code: 'ETIMEDOUT'}}), 'unexpected');
});

test('retained issuer diagnostics admit fixed categories only from the current phase', () => {
  const source = readFileSync('acceptance/onesa/device.sh', 'utf8');
  const filter = source.match(/awk -v from="\$portal_log_start" '([^']*ONESA_DEVICE_AUTHORIZE_ERROR[^']*)'/)?.[1];
  assert.ok(filter, 'the device runner must retain its anchored diagnostic filter');
  const secret = 'private-credential-callback-code';
  const output = execFileSync('awk', ['-v', 'from=1', filter], {
    input: [
      'ONESA_DEVICE_AUTHORIZE_ERROR connection-reset',
      'ONESA_DEVICE_AUTHORIZE_ERROR database-connect-timeout',
      'ONESA_DEVICE_AUTHORIZE_ERROR database-connection-terminated',
      'ONESA_DEVICE_AUTHORIZE_ERROR database-connection-terminated ' + secret,
      'ONESA_DEVICE_AUTHORIZE_ERROR ' + secret,
      secret + ' ONESA_DEVICE_AUTHORIZE_ERROR database-connect-timeout',
      'ONESA_DEVICE_AUTHORIZE_ERROR unexpected',
    ].join('\n') + '\n',
    encoding: 'utf8',
  });
  assert.equal(output, 'ONESA_DEVICE_AUTHORIZE_ERROR database-connect-timeout\nONESA_DEVICE_AUTHORIZE_ERROR database-connection-terminated\nONESA_DEVICE_AUTHORIZE_ERROR unexpected\n');
  assert.equal(output.includes(secret), false);
});

test('retained Portal account-load diagnostics admit only fixed stages, statuses and categories', () => {
  const source = readFileSync('acceptance/onesa/device.sh', 'utf8');
  const statusFilter = source.match(/awk -v from="\$portal_log_start" '([^']*ONESA_DEVICE_ACCOUNT \(config[^']*)'/)?.[1];
  const errorFilter = source.match(/awk -v from="\$portal_log_start" '([^']*ONESA_DEVICE_ACCOUNT_ERROR[^']*)'/)?.[1];
  assert.ok(statusFilter, 'the device runner must retain its anchored account status filter');
  assert.ok(errorFilter, 'the device runner must retain its anchored account error filter');
  const secret = 'private-interaction-credential-or-database-detail';
  const run = (filter: string, lines: string[]) => execFileSync('awk', ['-v', 'from=1', filter], {
    input: ['ONESA_DEVICE_ACCOUNT config 503', ...lines].join('\n') + '\n', encoding: 'utf8',
  });
  const status = run(statusFilter, [
    'ONESA_DEVICE_ACCOUNT config 503', 'ONESA_DEVICE_ACCOUNT interaction 404',
    'ONESA_DEVICE_ACCOUNT interaction upstream-error', 'ONESA_DEVICE_ACCOUNT config 200',
    'ONESA_DEVICE_ACCOUNT config 503 ' + secret, 'ONESA_DEVICE_ACCOUNT ' + secret + ' 503',
    secret + ' ONESA_DEVICE_ACCOUNT config 503',
  ]);
  assert.equal(status, 'ONESA_DEVICE_ACCOUNT config 503\nONESA_DEVICE_ACCOUNT interaction 404\nONESA_DEVICE_ACCOUNT interaction upstream-error\n');
  const errors = run(errorFilter, [
    'ONESA_DEVICE_ACCOUNT_ERROR database-capacity', 'ONESA_DEVICE_ACCOUNT_ERROR unexpected',
    'ONESA_DEVICE_ACCOUNT_ERROR database-capacity ' + secret, 'ONESA_DEVICE_ACCOUNT_ERROR ' + secret,
    'ONESA_DEVICE_AUTHORIZE_ERROR connection-reset',
  ]);
  assert.equal(errors, 'ONESA_DEVICE_ACCOUNT_ERROR database-capacity\nONESA_DEVICE_ACCOUNT_ERROR unexpected\n');
  assert.equal(status.includes(secret) || errors.includes(secret), false);
});

test('split native acceptance diagnostics reveal only fixed phase and landmark labels', () => {
  const directory=mkdtempSync(join(tmpdir(),'farmer-redaction-'));
  try {
    const secret='private-credential-and-callback-code';
    writeFileSync(join(directory,'hierarchy.json'),`tab-forum ${secret}`);
    writeFileSync(join(directory,'entry.log'),`Completed ${secret}`);
    writeFileSync(join(directory,'browser.log'),`Error: ${secret} https://localhost/callback?code=${secret}`);
    writeFileSync(join(directory,'complete.log'),`[Failed] Assertion is false: forum-new ${secret}`);
    writeFileSync(join(directory,'untrusted.log'),`[Failed] Password ${secret}`);
    const output=execFileSync(process.execPath,['acceptance/onesa/redact.mjs',directory],{encoding:'utf8'});
    assert.equal(output,'Visible screen landmarks: tab-forum\nFailed phase: browser\nFailed command landmarks: none identified\nFailed phase: complete\nFailed command landmarks: forum-new\n');
    assert.equal(output.includes(secret),false);
    // The seeded discussion id comes only from the environment and is never
    // printed; a fixed word says whether its entry was in the hierarchy.
    const seeded='0f2d6c1e-5b7a-4c3d-9e8f-123456789abc';
    const withSeeded=(id:string)=>execFileSync(process.execPath,['acceptance/onesa/redact.mjs',directory],{encoding:'utf8',env:{...process.env,FORUM_DISCUSSION_ID:id}});
    assert.ok(withSeeded(seeded).startsWith('Visible screen landmarks: tab-forum\nSeeded discussion entry in failure hierarchy: absent\n'));
    assert.equal(withSeeded(seeded).includes(seeded),false);
    assert.equal(withSeeded('not-an-id '+secret).includes('Seeded discussion'),false);
    writeFileSync(join(directory,'hierarchy.json'),`tab-forum forum-open-${seeded} ${secret}`);
    assert.ok(withSeeded(seeded).startsWith('Visible screen landmarks: tab-forum, forum-open-\nSeeded discussion entry in failure hierarchy: present\n'));
    assert.equal(withSeeded(seeded).includes(seeded)||withSeeded(seeded).includes(secret),false);
  } finally { rmSync(directory,{recursive:true,force:true}); }
});


test('unfinished private auth commands retain only fixed categories and never values', () => {
  const directory=mkdtempSync(join(tmpdir(),'farmer-redaction-'));
  try {
    const email='private-user@example.invalid',secret='private-password-pkce-and-recovery';
    const capture=join(directory,'2026-11-12_000000','cold');mkdirSync(capture,{recursive:true});
    writeFileSync(join(capture,'commands.json'),JSON.stringify([
      {command:{assertConditionCommand:{condition:{visible:{textRegex:'^'+email+'$'}}}},metadata:{status:'FAILED'}},
      {command:{assertConditionCommand:{condition:{visible:{textRegex:'^(Dzokera muOnesa Farmer|Buyela ku-Onesa Farmer|Return to Onesa Farmer)$'}}}},metadata:{status:'RUNNING'}},
      {command:{assertConditionCommand:{condition:{visible:{idRegex:'first-farm-invitation'}}}},metadata:{status:'RUNNING'}},
      {command:{inputTextCommand:{text:secret}},metadata:{status:'COMPLETED'}},
      {command:{privateUnrecognizedCommand:secret},metadata:{status:'FAILED'}},
    ]));
    writeFileSync(join(capture,'ignored.json'),JSON.stringify({value:secret}));
    const output=execFileSync(process.execPath,['acceptance/onesa/redact.mjs',directory],{encoding:'utf8'});
    assert.equal(output,'Visible screen landmarks: \nUnfinished command categories: assert-visibility / auth-email-readback / failed, assert-visibility / callback-return / running, assert-visibility / native-workspace / running, unclassified / unclassified / failed\n');
    for (const value of [email,secret,'privateUnrecognizedCommand','2026-11-12_000000']) assert.equal(output.includes(value),false);
  } finally { rmSync(directory,{recursive:true,force:true}); }
});

test('private driver exceptions expose fixed classes without raw errors or URLs', () => {
  const directory=mkdtempSync(join(tmpdir(),'farmer-redaction-'));
  try {
    const secret='private-password-pkce-and-recovery';
    writeFileSync(join(directory,'xctest_runner_2026-11-12_000000.log'),
      'Failed to get matching snapshots: Application com.apple.SafariViewService is not running '+secret+' https://localhost/callback?code='+secret);
    writeFileSync(join(directory,'untrusted.log'),'TimeoutException '+secret);
    symlinkSync(join(directory,'untrusted.log'),join(directory,'device-xctest.log'));
    for (const errorClass of ['XCTestServerError','XCUITestServerError','DeviceUnreachableException']) {
      writeFileSync(join(directory,'maestro.log'),errorClass+': '+secret);
      const output=execFileSync(process.execPath,['acceptance/onesa/redact.mjs',directory],{encoding:'utf8'});
      assert.equal(output,'Visible screen landmarks: \nDiagnostic failure categories: driver-unreachable, ios-snapshot\n');
      for (const value of [secret,'https://','SafariViewService','TimeoutException',errorClass]) assert.equal(output.includes(value),false);
    }
  } finally { rmSync(directory,{recursive:true,force:true}); }
});

test('Chrome handoff waits for one visible page at an exact fixture origin', async () => {
  const {waitForVisibleFixturePage} = await import('../acceptance/onesa/chrome-tab.mjs');
  const issuer = 'https://localhost:46501';
  const allowed = [issuer, 'https://127.0.0.1:46502'];
  const candidate = (url: string, visible: boolean) => ({
    url: () => url,
    evaluate: async () => visible,
    isClosed: () => false,
  });
  const selected = candidate(issuer + '/sign-in', true);
  const stale = candidate(issuer + '/sign-in', false);
  const foreign = { ...selected, url: () => 'https://elsewhere.invalid/', evaluate: () => assert.fail('unrelated tab inspected') };
  const snapshots = [[foreign, stale], [foreign, stale, selected]];
  const browser = {contexts: () => [{pages: () => snapshots.shift() ?? [selected]}]};
  assert.equal(await waitForVisibleFixturePage(browser, allowed, 1000, 1), selected);
  await assert.rejects(waitForVisibleFixturePage({contexts: () => [{pages: () => [selected, selected]}]}, allowed, 0),
    /Ambiguous visible fixture tabs/);
  await assert.rejects(waitForVisibleFixturePage({contexts: () => [{pages: () => [foreign, stale]}]}, allowed, 0),
    /No visible fixture tab/);
});

test('exact seeded forum assertion emits no discussion title or record ID', () => {
  const directory=mkdtempSync(join(tmpdir(),'farmer-discussion-'));
  try {
    writeFileSync(join(directory, 'complete.log'), '[Failed] Scroll to forum-open-private-id with title private-title');
    const output=execFileSync(process.execPath,['acceptance/onesa/redact.mjs',directory],{encoding:'utf8'});
    assert.match(output,/Failed workspace assertion: seeded discussion title/);
    assert.doesNotMatch(output,/private-id|private-title/);
  } finally { rmSync(directory,{recursive:true,force:true}); }
});

test('only an allowlisted Chrome phase can leave the private browser log', () => {
  const directory = mkdtempSync(join(tmpdir(), 'farmer-browser-stage-'));
  try {
    writeFileSync(join(directory, 'browser.log'), [
      'ONESA_BROWSER_FAILED_STAGE private-credential-and-callback-code',
      'ONESA_BROWSER_FAILED_STAGE mfa-submit',
      'private unknown input',
    ].join('\n'));
    const output = execFileSync(process.execPath, ['acceptance/onesa/redact.mjs', directory], {encoding: 'utf8'});
    assert.equal(output, 'Visible screen landmarks: \nFailed Chrome stage: mfa-submit\n');
  } finally { rmSync(directory,{recursive:true,force:true}); }
});

test('iOS Portal submission requires the expected email and a filled secure field; diagnostics expose neither', () => {
  const directory = mkdtempSync(join(tmpdir(), 'farmer-safari-form-'));
  try {
    const email = 'test-account@example.invalid';
    const password = 'synthetic-form-value';
    const data = join(directory, 'fixture.json');
    const screen = join(directory, 'screen.json');
    writeFileSync(data, JSON.stringify({ MEMBER_EMAIL: email, PASSWORD: password }));
    const check = (shownEmail: string, shownPassword: string, label = 'Password') => {
      return () => {
        writeFileSync(screen, JSON.stringify({ children: [
          { attributes: { accessibilityText: 'Email address', value: shownEmail } },
          { attributes: { accessibilityText: label, value: shownPassword } },
        ] }));
        return execFileSync(process.execPath, ['acceptance/onesa/verify-ios-email.mjs', screen, data, 'member'], { encoding: 'utf8', stdio: 'pipe' });
      };
    };
    assert.equal(check(email, '•'.repeat(password.length))(), '');
    const cases: [() => string, string[]][] = [
      [check(email, ''), ['password']],
      [check(email, '•'.repeat(password.length - 1)), ['password']],
      [check('other@example.invalid', '•'.repeat(password.length)), ['email']],
      [check(email, password), ['password']],
      [check(email, '•'.repeat(password.length), 'Other control'), ['password']],
      [check('other@example.invalid', ''), ['email', 'password']],
    ];
    for (const [attempt, fields] of cases) {
      assert.throws(attempt, (error: unknown) => {
        if (!error || typeof error !== 'object' || !('stderr' in error)) return false;
        const message = String(error.stderr);
        const expected = fields.map(field => 'ONESA_IOS_FIELD_UNVERIFIED ' + field);
        expected.push('The Portal email control or secure password control was not filled as expected.');
        assert.equal(message.trim(), expected.join('\n'));
        writeFileSync(join(directory, 'browser.log'), message + '\nONESA_IOS_FIELD_UNVERIFIED ' + password);
        const publicText = execFileSync(process.execPath, ['acceptance/onesa/redact.mjs', directory], { encoding: 'utf8' });
        for (const field of fields) assert.ok(publicText.includes('Unverified Portal field: ' + field));
        return !publicText.includes(email) && !publicText.includes(password);
      });
    }
  } finally { rmSync(directory, { force: true, recursive: true }); }
});
