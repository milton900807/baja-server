// WHERE AN UPLOAD LANDS, READ OUT OF src/index.ts RATHER THAN RESTATED HERE.
//
//     node tools/test/upload-path.js
//
// Uploading to the drive root put the file in <key>/<encodeEmail>/someone@example.com
// instead of <key>/<encodeEmail>. manchester/fb.js opens its file browser at
// '/' + getUser(), so every path it reports is rooted at the caller's plain address, and
// /upload joined that address on as a folder name. The listing route has always rewritten
// it, with replaceEmailsWithPlaceholder and then reduceContiguousNodes; /upload never
// called them.
//
// The helpers and the resolution block are pulled out of the real source by name, so a
// change to either is a change to what these assertions run. A copy of the rule here would
// keep passing while the server did something else, which is the failure this whole bug is
// an instance of.
const fs = require('fs');
const path = require('path');

let fails = 0;
const ok = (c, m) => { console.log((c ? '  ok   ' : '  FAIL ') + m); if (!c) fails++; };

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'index.ts'), 'utf8');

// A top-level function, by name, with its braces balanced.
const fnSrc = (name) => {
    const at = SRC.indexOf('function ' + name + '(');
    if (at < 0) throw new Error('no function ' + name + ' in src/index.ts');
    let i = SRC.indexOf('{', at), depth = 0;
    for (let j = i; j < SRC.length; j++) {
        if (SRC[j] === '{') depth++;
        else if (SRC[j] === '}' && --depth === 0) return SRC.slice(at, j + 1);
    }
    throw new Error('unbalanced ' + name);
};

// TypeScript annotations on the parameters, dropped: these two take and return strings.
const strip = (s) => s.replace(/\(([^)]*)\)/, (m, args) =>
    '(' + args.split(',').map((a) => a.split(':')[0].trim()).join(', ') + ')');

const helpers = strip(fnSrc('replaceEmailsWithPlaceholder')) + '\n' + strip(fnSrc('reduceContiguousNodes'));

// The resolution block itself, from the /upload route.
const from = SRC.indexOf('let want = pathr ?');
const to = SRC.indexOf('uploadPath = want;', from);
if (from < 0 || to < 0) throw new Error('the /upload resolution block has moved or changed shape');
const block = SRC.slice(from, to + 'uploadPath = want;'.length);

const resolve = (key, puser, pathr) => {
    let refused = null;
    const res = { status: () => ({ json: (o) => { refused = o; return o; } }) };
    const fn = new Function('path', 'key', 'puser', 'pathr', 'res', 'console',
        helpers + '\nlet uploadPath = null;\n' + block + '\nreturn uploadPath;');
    const out = fn(path, key, puser, pathr, res, { error: () => { } });
    return refused ? { refused: true } : { at: out };
};

const KEY = '/home/ubuntu/baja-users';
const HASH = '36422442b36c5271f5806c0e2c959eb7dd477dc64602571dad903799b66737ae';
const ROOT = KEY + '/' + HASH;

console.log('the drive root, which is what was reported');
ok(resolve(KEY, HASH, '/someone@example.com/').at === ROOT,
    'an upload at the root lands in the root: ' + resolve(KEY, HASH, '/someone@example.com/').at);
ok(resolve(KEY, HASH, '').at === ROOT,
    'and so does one that sends no path at all: ' + resolve(KEY, HASH, '').at);

console.log('a folder under it keeps its folder');
ok(resolve(KEY, HASH, '/someone@example.com/projects/').at === ROOT + '/projects',
    'the address is replaced, the folder is not: ' + resolve(KEY, HASH, '/someone@example.com/projects/').at);
ok(resolve(KEY, HASH, '/someone@example.com/a/b/').at === ROOT + '/a/b',
    'however deep it goes');

console.log('a caller that already sends a path relative to the drive is unchanged');
// baja/files.js and the other four callers never had the address in their paths. The fix
// must not move THEIR uploads, so the rewrite has to be a no-op on a path without an email.
ok(resolve(KEY, HASH, '/projects/').at === ROOT + '/projects',
    'no email in the path means nothing to rewrite: ' + resolve(KEY, HASH, '/projects/').at);
ok(resolve(KEY, HASH, '/my@folder').at !== undefined, 'and an odd name does not crash it');

console.log('someone else’s address cannot be written into');
ok(resolve(KEY, HASH, '/other@example.com/').at === ROOT,
    'any address in the path becomes the CALLER’s folder, not the one named');

console.log('and the path cannot leave the drive');
ok(resolve(KEY, HASH, '../../../etc').refused === true, 'a climb out is refused');
ok(resolve(KEY, HASH, '/a/../../..').refused === true, 'including one that climbs after descending');
ok(resolve(KEY, HASH, '/a/../b').at === ROOT + '/b', 'but a harmless .. inside the drive still resolves');

console.log(fails ? ('\n' + fails + ' FAILED') : '\nall assertions passed');
process.exit(fails ? 1 : 0);
