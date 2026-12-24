import 'server-only';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { deflateSync } from 'node:zlib';
import { sandboxConflict } from '@/lib/sandbox/errors';
import type {
  EvaluationResult,
  PublicEvaluationDiagnosticLocation,
} from '@/lib/pbl/v3/domain/orchestration/types';
import { MAX_COMMAND_BYTES, type SandboxCommandResult } from '@/lib/sandbox/types';
import type { InstalledProject } from './catalog';
import { additionalBuildSources } from './build-command';
import { validSourcePath } from './workspace-files';
import type { DecisionRecord } from '@/lib/pbl/v3/domain/orchestration/decisions';

export interface ProjectEvaluation {
  /** Public choice IDs this assessment consumes from the host's formal records. */
  decisionInputs?: string[];
  /** Host-bound option IDs, frozen with the existing evaluation command receipt. */
  decisionContext?: Record<string, string>;
  /** Private course resources, staged only in the evaluation's temporary directory. */
  resources?: Record<string, string>;
  /** Deployment-owned argv, not user-provided shell text. */
  prepare?: string[];
  /** Host-derived positions of appended source filenames; these are not template arguments. */
  prepareLiteralArgIndexes?: number[];
  /** Expected stdout stays on the host; it is never part of the execution payload. */
  cases: {
    id: string;
    label?: string;
    argv: string[];
    stdout: string;
    stdin?: string;
    literalArgIndexes?: number[];
  }[];
}
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Snapshot apps can require a completed run outside the saved source tree.
 * Existing packages identify this check with a public PASS marker. Other
 * cases (including private expected output) retain the ordinary test policy. */
export function applicationEvidenceCase(project: InstalledProject, milestone: string) {
  const spec = project.evaluations[milestone];
  if (!project.application || project.assessmentWorkspace !== 'snapshot' || spec?.prepare) return;
  const id = `${milestone}-evidence`;
  return spec?.cases.find((c) => c.id === id && c.stdout.replace(/\r\n?/g, '\n') === `PASS ${id}\n`)
    ?.id;
}

export function evaluationFor(
  project: InstalledProject,
  milestone: string,
  paths: readonly string[] = [],
  decisions: readonly DecisionRecord[] = [],
) {
  const installed = project.evaluations[milestone];
  if (!installed?.cases.length)
    throw sandboxConflict('No evaluation is installed for this milestone.');
  const decisionContext = installed.decisionInputs?.length
    ? Object.fromEntries(
        installed.decisionInputs.map((id) => {
          const definition = project.definition.decisions.find((choice) => choice.id === id);
          const record = decisions.find((choice) => choice.id === id);
          const option = definition?.options.find((item) => item.id === record?.chosen);
          if (!option || definition?.responseType === 'text')
            throw sandboxConflict(
              'Submit the required project choices before running this assessment.',
            );
          return [id, option.id];
        }),
      )
    : undefined;
  const added = additionalBuildSources(project, paths, '.java');
  // Normalize only for matching/deduplication; preserve authored argv verbatim.
  // Template arguments are not learner-source references. Additional sources
  // still come exclusively from the existing project-source permission policy.
  const sourcePath = (arg: string) => {
    if (/\{(?:build|resources)\}/.test(arg)) return '';
    const path = posix.normalize(arg);
    return validSourcePath(path) ? path : '';
  };
  const compile = (argv: string[]) => {
    const existing = new Set(argv.map(sourcePath));
    if (
      argv[0] !== 'javac' ||
      !added.length ||
      ![...existing].some((path) => Object.hasOwn(project.files, path) && path.endsWith('.java'))
    )
      return { argv };
    const sources = added.filter((path) => !existing.has(path));
    return {
      argv: [...argv, ...sources.map((path) => `./${path}`)],
      ...(sources.length
        ? { literalArgIndexes: sources.map((_, index) => argv.length + index) }
        : {}),
    };
  };
  const prepare = installed.prepare ? compile(installed.prepare) : undefined;
  const spec = {
    ...installed,
    ...(decisionContext ? { decisionContext } : {}),
    ...(prepare
      ? {
          prepare: prepare.argv,
          ...(prepare.literalArgIndexes
            ? { prepareLiteralArgIndexes: prepare.literalArgIndexes }
            : {}),
        }
      : {}),
    cases: installed.cases.map((test) => ({ ...test, ...compile(test.argv) })),
  };
  if (!project.coursePackage) return spec;
  const privateFiles = new Set([
    ...Object.values(project.coursePackage.descriptor.runtime.evaluations),
    ...project.definition.visibility.answerKeys,
  ]);
  const resources = Object.fromEntries(
    Object.entries(project.coursePackage.bundle.files).filter(
      ([path]) => /^tests\//.test(path) && !privateFiles.has(path),
    ),
  );
  return { ...spec, resources };
}
/** Return observations, not a learner-controlled verdict. The host owns expected values.
 * This is learning feedback, not a hostile-code grading boundary: parent and child share the sandbox identity.
 */
export function evaluationCommand(
  spec: ProjectEvaluation,
  requestId: string,
  sourceFiles?: Readonly<Record<string, string>>,
  mode: 'author' | 'learner' = 'learner',
  evidenceCase?: string,
) {
  if (spec.decisionInputs?.some((id) => !Object.hasOwn(spec.decisionContext ?? {}, id)))
    throw sandboxConflict('Assessment choices must be bound to formal records before execution.');
  const source = sourceFiles && Object.keys(sourceFiles).sort();
  const sourceHash = createHash('sha256');
  for (const path of source ?? []) {
    if (!validSourcePath(path)) throw sandboxConflict('Invalid assessment source path.');
    const text = sourceFiles![path]!;
    sourceHash.update(path + '\0' + Buffer.byteLength(text) + '\0' + text);
  }
  const execution = {
    ...(source ? { source, sourceHash: sourceHash.digest('hex') } : {}),
    ...(spec.decisionContext ? { decisionContext: spec.decisionContext } : {}),
    prepare: spec.prepare,
    ...(spec.prepareLiteralArgIndexes?.length
      ? { prepareLiteralArgIndexes: spec.prepareLiteralArgIndexes }
      : {}),
    resources: spec.resources,
    cases: spec.cases.map(({ id, argv, stdin, literalArgIndexes }) => ({
      id,
      argv,
      stdin,
      ...(literalArgIndexes?.length ? { literalArgIndexes } : {}),
    })),
  };
  // Only a retry of a failed live check runs it first. Reuse that observation
  // in its authored position so a successful retry runs every case exactly once.
  const evidenceIndex = evidenceCase ? execution.cases.findIndex((c) => c.id === evidenceCase) : -1;
  if (evidenceIndex >= 0) execution.cases.unshift(...execution.cases.splice(evidenceIndex, 1));
  const readiness =
    evidenceIndex < 0
      ? ''
      : `
   if len(results)==1:
    if reason is not None:
     print('PBL_EVIDENCE_UNAVAILABLE:'+cfg['requestId']); raise SystemExit(0)
    if observed!=hashlib.sha256(('PASS '+case['id']+'\\n').encode()).hexdigest():
     print('PBL_EVIDENCE_REQUIRED:'+cfg['requestId']); raise SystemExit(0)
  results.insert(${evidenceIndex},results.pop(0))`;
  const payload = Buffer.from(JSON.stringify({ spec: execution, requestId }));
  // Optional host choices and source isolation keep existing runner receipts compatible.
  const boundEnvironment = spec.decisionContext !== undefined;
  // Only the author can repair a private check. Keep the learner command byte-for-byte stable.
  const privateCompileFailure =
    mode === 'author'
      ? "print('PBL_CHECK_COMPILE_ERROR:'+cfg['requestId']); raise SystemExit(0)"
      : "raise OSError('Assessment compilation could not be attributed to public source')";
  const render = (encoded: Buffer, compressed = false) => {
    const decoded = `base64.b64decode(${JSON.stringify(encoded.toString('base64'))})`;
    const script = `import base64,json,subprocess,tempfile,os,hashlib,resource,re${compressed ? ',zlib' : ''}
cfg=json.loads(${compressed ? `zlib.decompress(${decoded})` : decoded})
spec=cfg['spec']; results=[]; build=True; buildReason=None; locations=[]
def diagnose(raw):
 text=re.sub(r'\\x1b\\[[0-?]*[ -/]*[@-~]','',raw); found=[]; compilation=False
 patterns=[r'(?m)^(?:\\[ERROR\\]\\s+)?([^\\n]+?\\.java):(?:\\[(\\d+),\\d+\\]|(\\d+)):?\\s*(.*)',r'File "([^"\\n]+\\.py)", line (\\d+)']
 for pattern in patterns:
  for m in re.finditer(pattern,text):
   if m[1].endswith('.py') and not re.search(r'(?:SyntaxError|IndentationError|TabError):',text): continue
   if m[1].endswith('.java') and re.fullmatch(r'(?:\\[ERROR\\]\\s+)?\\s*at\\s+[^\\s(]+\\([^()]*\\.java:\\d+\\)\\s*',m[0]): continue
   compilation=True; path=os.path.relpath(os.path.realpath(m[1].strip()),os.getcwd())
   if path=='..' or path.startswith('../'): continue
   line=int(m[2] or m[3]); message=m[4] if path.endswith('.java') else ''
   code='cannot_find_symbol' if 'cannot find symbol' in message else 'type_mismatch' if 'incompatible types' in message else 'invalid_method_call' if 'cannot be applied to given types' in message else 'missing_package' if re.search(r'package .+ does not exist',message) else 'compile_error'
   item={'file':path,'line':line,'code':code}
   if item not in found: found.append(item)
 return found[:8] if found or not compilation else None
with tempfile.TemporaryDirectory(prefix='pbl-check-') as out:
 resources=os.path.join(out,'evaluation'); os.makedirs(resources)
 for path,text in spec.get('resources',{}).items():
  target=os.path.join(resources,path); os.makedirs(os.path.dirname(target),exist_ok=True)
  with open(target,'w',encoding='utf-8') as f: f.write(text)
 def run(argv,stdin='',literal=()):
  literal=set(literal)${boundEnvironment ? "\n  env=os.environ.copy(); env.pop('OPENMAIC_PBL_DECISIONS',None)\n  env['OPENMAIC_PBL_DECISIONS']=json.dumps(spec['decisionContext'])" : ''}
  with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
   proc=subprocess.Popen([a if i in literal else a.replace('{build}',out).replace('{resources}',resources) for i,a in enumerate(argv)],stdin=subprocess.PIPE,stdout=output,stderr=errors${boundEnvironment ? ',env=env' : ''},preexec_fn=lambda: resource.setrlimit(resource.RLIMIT_FSIZE,(1048576,1048576)))
   try: proc.communicate(input=stdin.encode('utf-8'),timeout=15)
   except subprocess.TimeoutExpired:
    proc.kill(); proc.communicate(); raise
   output.seek(0); data=output.read(1048577)
   errors.seek(0); diagnostic=diagnose(errors.read(65536).decode('utf-8',errors='replace')+'\\n'+data[:65536].decode('utf-8',errors='replace')) if proc.returncode else []
   if diagnostic is None: ${privateCompileFailure}
   if len(data)>1048576: return proc.returncode,None,diagnostic
   text=data.decode('utf-8').replace('\\r\\n','\\n').replace('\\r','\\n')
   return proc.returncode,hashlib.sha256(text.encode('utf-8')).hexdigest(),diagnostic
 try:
${
  sourceFiles
    ? `  from pathlib import Path
  root=Path.cwd().resolve(); work=Path(out)/'source'; work.mkdir()
  total=0; digest=hashlib.sha256()
  for name in spec['source']:
   source=(root/name).resolve()
   if not source.is_relative_to(root) or not source.is_file():
    raise OSError('Assessment source unavailable')
   with source.open('rb') as f: data=f.read(1048577-total)
   total+=len(data)
   if total>1048576: raise OSError('Assessment source limit exceeded')
   try: text=data.decode('utf-8-sig').encode('utf-8')
   except UnicodeError: raise OSError('Assessment source encoding changed')
   digest.update(name.encode()+bytes(1)+str(len(text)).encode()+bytes(1)+text)
   target=work/name; target.parent.mkdir(parents=True,exist_ok=True); target.write_bytes(data)
  if digest.hexdigest()!=spec['sourceHash']: raise OSError('Assessment source changed')
  os.chdir(work)
`
    : ''
}  if spec.get('prepare'):
   code,_,locations=run(spec['prepare'],literal=spec.get('prepareLiteralArgIndexes',())); build=code==0
   if not build: buildReason='build'
  for case in spec['cases']:
   observed=None; exitCode=None; reason='not_run'
   if build:
    try:
     exitCode,observed,diagnostic=run(case['argv'],case.get('stdin',''),case.get('literalArgIndexes',())); locations.extend(diagnostic)
     reason='execution' if exitCode else ('output' if observed is None else None)
    except subprocess.TimeoutExpired: reason='timeout'
    except (OSError,UnicodeError): reason='environment'
   results.append({'id':case['id'],'stdoutDigest':observed,'exitCode':exitCode,'reason':reason})${readiness}
 except subprocess.TimeoutExpired: build=False; buildReason='timeout'
 except OSError: build=False; buildReason='environment'
print('PBL_RESULT:'+cfg['requestId']+':'+json.dumps({'build':build,'buildReason':buildReason,'checks':results,'locations':locations[:8]},separators=(',',':')))
`;
    const inline = `python3 -c ${quote(script)}`;
    // A staged shell script must not put the Python program back into argv:
    // Linux also limits the size of each individual process argument.
    return compressed && Buffer.byteLength(inline) > MAX_COMMAND_BYTES
      ? `python3 <<'OPENMAIC_ASSESSMENT_PROGRAM'\n${script}OPENMAIC_ASSESSMENT_PROGRAM\n`
      : inline;
  };
  const command = render(payload);
  // The isolated runner adds source paths and verification code to the authored
  // assessment. Keep its transport bounded without changing legacy commands.
  return source && Buffer.byteLength(command) > MAX_COMMAND_BYTES
    ? render(deflateSync(payload), true)
    : command;
}
type Receipt = {
  build: boolean;
  buildReason?: 'build' | 'timeout' | 'environment';
  checks: NonNullable<NonNullable<EvaluationResult['publicDiagnostics']>['caseResults']>;
  locations: PublicEvaluationDiagnosticLocation[];
};

/** Only the installed case identities and a complete run-specific receipt establish evidence. */
function evaluationReceipt(
  spec: ProjectEvaluation,
  id: string,
  output: string,
  sourcePaths: readonly string[] = [],
): Receipt | null {
  const prefix = `PBL_RESULT:${id}:`;
  const lines = output.split('\n').filter((line) => line.startsWith(prefix));
  if (lines.length !== 1) return null;
  try {
    const value = JSON.parse(lines[0]!.slice(prefix.length));
    if (
      typeof value.build !== 'boolean' ||
      !Array.isArray(value.checks) ||
      value.checks.length !== spec.cases.length ||
      (value.buildReason != null &&
        !['build', 'timeout', 'environment'].includes(value.buildReason))
    )
      return null;
    const locations: PublicEvaluationDiagnosticLocation[] = [];
    if (value.locations != null) {
      if (!Array.isArray(value.locations) || value.locations.length > 8) return null;
      const codes = [
        'cannot_find_symbol',
        'type_mismatch',
        'invalid_method_call',
        'missing_package',
        'compile_error',
      ];
      for (const item of value.locations) {
        if (
          !sourcePaths.includes(item?.file) ||
          !Number.isSafeInteger(item.line) ||
          item.line < 1 ||
          item.line > 10_000_000 ||
          !codes.includes(item.code)
        )
          return null;
        if (
          !locations.some(
            (location) =>
              location.file === item.file &&
              location.line === item.line &&
              location.code === item.code,
          )
        )
          locations.push({ file: item.file, line: item.line, code: item.code });
      }
    }
    const reasons = ['output', 'execution', 'timeout', 'environment', 'not_run'];
    const checks: Receipt['checks'] = spec.cases.map((c, index) => {
      const result = value.checks[index];
      if (
        result?.id !== c.id ||
        (result.exitCode !== null && !Number.isSafeInteger(result.exitCode)) ||
        (result.stdoutDigest !== null && !/^[a-f0-9]{64}$/.test(result.stdoutDigest ?? '')) ||
        (result.reason != null && !reasons.includes(result.reason))
      )
        throw new Error('Invalid case receipt');
      if (result.reason == null && (result.exitCode !== 0 || !result.stdoutDigest || !value.build))
        throw new Error('Incomplete observation');
      const passed =
        value.build &&
        result.reason == null &&
        result.exitCode === 0 &&
        result.stdoutDigest ===
          createHash('sha256').update(c.stdout.replace(/\r\n?/g, '\n'), 'utf8').digest('hex');
      return {
        id: c.id,
        label: (c.label ?? c.id).slice(0, 160),
        passed,
        ...(!passed ? { reason: result.reason ?? 'output' } : {}),
      };
    });
    return { build: value.build, buildReason: value.buildReason ?? undefined, checks, locations };
  } catch {
    return null;
  }
}
export function evaluationPassed(spec: ProjectEvaluation, id: string, output: string): boolean {
  const receipt = evaluationReceipt(spec, id, output);
  return receipt?.build === true && receipt.checks.every((c) => c.passed);
}

/** Match OpenPBL's public-diagnostics boundary without its Maven-specific runtime. */
export function evaluationOutcome(
  spec: ProjectEvaluation,
  id: string,
  observed: Pick<SandboxCommandResult, 'state' | 'exitCode' | 'stdout' | 'stderr'>,
  sourcePaths: readonly string[] = [],
): Pick<EvaluationResult, 'status' | 'failureKind' | 'publicFeedback' | 'publicDiagnostics'> {
  const receipt =
    observed.state === 'exited' && observed.exitCode === 0
      ? evaluationReceipt(spec, id, observed.stdout, sourcePaths)
      : null;
  if (
    !receipt ||
    receipt.buildReason === 'environment' ||
    receipt.buildReason === 'timeout' ||
    (!receipt.build && !receipt.locations.length) ||
    receipt.checks.some((c) => c.reason === 'environment')
  )
    return {
      status: 'error',
      failureKind: 'infrastructure',
      publicFeedback:
        'The evaluation could not produce a reliable result. Check the project environment and rerun.',
      publicDiagnostics: {
        kind: 'infrastructure',
        summary: 'No reliable test verdict is available; this is not a confirmed code failure.',
        reportGenerated: false,
      },
    };
  const checks = receipt.checks;
  const passed = receipt.build && checks.every((c) => c.passed);
  const kind =
    !receipt.build || receipt.locations.length
      ? 'compile'
      : checks.some((c) => c.reason === 'timeout')
        ? 'timeout'
        : 'assertion';
  const reasons = {
    output: 'output did not satisfy the contract',
    execution: 'code could not execute successfully',
    timeout: 'check timed out',
    environment: 'test environment unavailable',
    not_run: 'not run because the build failed',
  };
  const feedback = [
    `${checks.filter((c) => c.passed).length} / ${checks.length} checks passed`,
    ...checks.map((c) => `${c.label}: ${c.passed ? 'passed' : reasons[c.reason ?? 'output']}`),
  ]
    .join('\n')
    .slice(0, 8000);
  return {
    status: passed ? 'passed' : 'failed',
    ...(passed ? {} : { failureKind: kind }),
    publicFeedback: feedback,
    publicDiagnostics: {
      kind,
      summary: passed
        ? 'All installed checks passed.'
        : kind === 'compile'
          ? 'The code build failed before tests could run.'
          : 'Some checks did not satisfy the project contract.',
      reportGenerated: receipt.build && kind !== 'compile',
      caseResults: checks,
      ...(receipt.locations.length ? { locations: receipt.locations } : {}),
    },
  };
}
