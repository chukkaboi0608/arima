import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importedSpecifiers } from '../src/g2/experiment.js';

// Forbidden-import screening for python experiments: a lexical defence in depth; the sandbox is the boundary.

test('python import forms are recognised; comments and relative imports are not', () => {
  const content = [
    'import os.path, sys as system',
    'from subprocess import run',
    'from socket import (socket,',
    '    AF_INET)',
    '  import http.client  # indented imports inside a function count',
    'x = 1; import ctypes',
    "mod = __import__('urllib.request')",
    'lib = importlib.import_module("multiprocessing")',
    '# import shutil',
    'from . import sibling',
    'from .pkg import thing',
    'from transitions import Machine',
  ].join('\n');
  assert.deepEqual(importedSpecifiers(content, 'python'),
    ['ctypes', 'http.client', 'multiprocessing', 'os.path', 'socket', 'subprocess', 'sys', 'transitions', 'urllib.request']);
});

test('the typescript screen is unchanged', () => {
  const ts = "import { a } from 'node:fs';\nimport b from \"./b.js\";\nconst c = require('child_process');\nawait import('net');\n";
  assert.deepEqual(importedSpecifiers(ts), ['./b.js', 'child_process', 'net', 'node:fs']);
  assert.deepEqual(importedSpecifiers(ts, 'typescript'), importedSpecifiers(ts));
});
