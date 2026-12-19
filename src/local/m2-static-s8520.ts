import { spawnSync } from 'node:child_process';
import { invalid } from '../m2/contracts.js';

export const staticRulePath = 'transitions/extensions/states.py';
export const staticOracleId = 'python-S8520';
export const staticRuleContract = 'Replace the list concatenation in add_state_features with itertools.chain.from_iterable and preserve the list result.';

// Read-only AST inspection. No target module, names from the target, or
// model-generated test is imported or executed by the host.
const inspect = `
import ast
import json
import sys

baseline_source, candidate_source = json.load(sys.stdin)
original = ast.parse(baseline_source)
edited = ast.parse(candidate_source)
old_expression = ast.parse("sum([c.dynamic_methods for c in inspect.getmro(CustomState) if hasattr(c, 'dynamic_methods')], [])", mode='eval').body

def matching_assignment(module):
    for method in module.body:
        if isinstance(method, ast.FunctionDef) and method.name == "add_state_features":
            for node in ast.walk(method):
                if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name) and node.targets[0].id == "method_list":
                    yield node

assignments = list(matching_assignment(original))
if len(assignments) != 1 or assignments[0].lineno != 233 or ast.dump(assignments[0].value) != ast.dump(old_expression):
    sys.exit(2)

if ast.dump(edited) == ast.dump(original):
    print('violation')
    sys.exit(0)

if any(marker in candidate_source.upper() for marker in ('NOSONAR', '# NOQA', 'SONAR.IGNORE')):
    sys.exit(2)

for import_text, callable_name in (('from itertools import chain', 'chain'), ('import itertools', 'itertools.chain')):
    expected_import = ast.dump(ast.parse(import_text).body[0])
    imports = [node for node in edited.body if ast.dump(node) == expected_import]
    if len(imports) != 1:
        continue
    example = (f"list({callable_name}.from_iterable("
        "c.dynamic_methods for c in inspect.getmro(CustomState) if hasattr(c, 'dynamic_methods')))")
    assignments[0].value = ast.parse(example, mode='eval').body
    remaining = ast.Module(body=[node for node in edited.body if node is not imports[0]], type_ignores=edited.type_ignores)
    if ast.dump(remaining) == ast.dump(original):
        print('remediated')
        sys.exit(0)

sys.exit(2)
`;

export function checkStaticS8520(baseline: Buffer, candidate: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!baseline.length || !candidate.length || baseline.length > 24 * 1024 || candidate.length > 24 * 1024) invalid();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const result = spawnSync('/usr/bin/python3', ['-I', '-B', '-S', '-c', inspect], {
    input: JSON.stringify([decoder.decode(baseline), decoder.decode(candidate)]),
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: '/nonexistent' }, shell: false,
    maxBuffer: 4096, timeout: 3000, encoding: 'utf8',
  });
  signal.throwIfAborted();
  return result.status === 0 && !result.error && result.stderr === ''
    ? result.stdout === 'violation\n' ? 'assertion-failure' as const
      : result.stdout === 'remediated\n' ? 'pass' as const : 'infra-error' as const
    : 'infra-error' as const;
}
