import { describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
vi.mock('server-only', () => ({}));
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import {
  packageBuiltin,
  fourStageStudyProject,
  validateProjectPackage,
  indexProjectFiles,
  packagedStageSkill,
  canonicalJson,
} from '@/lib/server/pbl-v3/project-package';
import { evaluationFor, evaluationCommand, evaluationPassed } from '@/lib/server/pbl-v3/evaluation';
import {
  readClassroomProjects,
  validateClassroomPackageCompatibility,
  attachClassroomProjects,
  installClassroomProjects,
  DECISION_RESPONSE_CAPABILITY,
  PRESENTATION_CAPABILITY,
  DECISION_CONTEXT_CAPABILITY,
  ASSESSMENT_WORKSPACE_CAPABILITY,
  SUBMISSION_FILE_CAPABILITY,
} from '@/lib/pbl/v3/package-client';
import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import { bindPackageReferences } from '@/lib/server/pbl-v3/project-resolver';
import { MAX_COMMAND_BYTES } from '@/lib/sandbox/types';
import { enumerateAssetManifest, validatePBLContent, isPBLV3Reference } from '@openmaic/dsl';

const source = (id = 'greeting-python-lab') =>
  installedProject({ id, version: id === 'greeting-python' ? '1.0.0' : '1.1.0' });
function revised(change: (files: Record<string, string>) => void) {
  const original = packageBuiltin(source());
  const files = { ...original.files };
  change(files);
  return indexProjectFiles(original.entry.id, original.entry.version, files);
}
function manifest(): ClassroomManifest {
  return {
    formatVersion: 1,
    exportedAt: '',
    appVersion: '',
    stage: { name: 'Course', createdAt: 1, updatedAt: 1 },
    agents: [],
    mediaIndex: {},
    scenes: [0, 1].map((order) => ({
      type: 'pbl',
      title: 'Project',
      order,
      content: { type: 'pbl', projectV3: source().ref },
    })),
  };
}
async function archive(bundle: ReturnType<typeof packageBuiltin>) {
  const zip = new JSZip();
  for (const [path, text] of Object.entries(bundle.files))
    zip.file(`${bundle.entry.root}/${path}`, text);
  return JSZip.loadAsync(await zip.generateAsync({ type: 'uint8array' }));
}
describe('self-contained PBL project packages', () => {
  it('preserves the model capability in an archive and rejects contradictory network policy', async () => {
    const modelBundle = (offline = false) =>
      revised((files) => {
        const descriptor = JSON.parse(files['project.json']);
        descriptor.runtime.model = true;
        if (offline) descriptor.runtime.offline = true;
        files['project.json'] = JSON.stringify(descriptor);
      });
    const bundle = modelBundle();
    const [loaded] = await readClassroomProjects(await archive(bundle), [bundle.entry]);
    expect(validateProjectPackage(loaded!).project.coursePackage?.descriptor.runtime.model).toBe(
      true,
    );
    expect(() => validateProjectPackage(modelBundle(true))).toThrow();
  });

  it.each([
    [false, undefined, 'exclusive'],
    [true, undefined, 'snapshot'],
    [false, 'snapshot', 'snapshot'],
    [true, 'exclusive', 'exclusive'],
  ] as const)(
    'resolves the assessment workspace independently of page delivery (static: %s, declaration: %s)',
    async (standalone, workspace, expected) => {
      const bundle = revised((files) => {
        const descriptor = JSON.parse(files['project.json']);
        descriptor.runtime.application = {
          title: 'Example',
          description: 'A project',
          port: 8000,
          healthPath: '/',
          argv: ['python3', 'src/main.py'],
          ...(standalone ? { frontendPath: 'index.html' } : {}),
        };
        files['skeleton/src/main.py'] = 'pass';
        files['skeleton/index.html'] = '<main>Example</main>';
        descriptor.definition.protectedPaths.push('index.html');
        descriptor.runtime.assessmentWorkspace = workspace;
        files['project.json'] = JSON.stringify(descriptor);
      });
      expect(validateProjectPackage(bundle).project.assessmentWorkspace).toBe(expected);
      const retained = validateProjectPackage(bundle, 'resolve');
      expect(retained.bundle.entry.checksum).toBe(bundle.entry.checksum);
      expect(retained.project.assessmentWorkspace).toBe(expected);
      const m = manifest();
      const fetcher = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(Response.json({ projects: [bundle] }));
      try {
        await attachClassroomProjects('example', m, new Map());
        expect(m.requiredCapabilities!.includes(ASSESSMENT_WORKSPACE_CAPABILITY)).toBe(
          workspace !== undefined,
        );
        if (workspace) {
          m.requiredCapabilities = m.requiredCapabilities!.filter(
            (c) => c !== ASSESSMENT_WORKSPACE_CAPABILITY,
          );
          fetcher.mockClear();
          await expect(installClassroomProjects(await archive(bundle), m)).rejects.toThrow(
            ASSESSMENT_WORKSPACE_CAPABILITY,
          );
          expect(fetcher).not.toHaveBeenCalled();
        }
      } finally {
        fetcher.mockRestore();
      }
    },
  );
  describe('submission files', () => {
    function example(submissionFile?: string, variant = 'normal') {
      const original = packageBuiltin(
        variant === 'legacy' ? source() : fourStageStudyProject(source()),
      );
      const files = { ...original.files };
      const descriptor = JSON.parse(files['project.json']);
      const path = descriptor.runtime.evaluations.greeting;
      const spec = JSON.parse(files[path]);
      descriptor.runtime.assessmentWorkspace = variant === 'exclusive' ? 'exclusive' : 'snapshot';
      if (variant !== 'no app')
        descriptor.runtime.application = {
          title: 'Greeting cards',
          description: 'Save a greeting card.',
          argv: ['python3', 'src/greeting.py'],
          port: 8000,
          healthPath: '/',
        };
      const [first, second] = spec.cases;
      first.id = 'greeting-evidence';
      first.stdout = 'PASS greeting-evidence\n';
      second.submissionFile = submissionFile;
      if (variant === 'stdin') second.stdin = '{}';
      descriptor.definition.milestones[0].publicTestFeedback = {
        [variant === 'wrong hint' ? first.id : second.id]: 'Save a card in the application.',
      };
      if (variant === 'two files' || variant === 'shared') {
        first.submissionFile = variant === 'shared' ? submissionFile : 'other.json';
        descriptor.definition.milestones[0].publicTestFeedback[first.id] = 'Save the preview.';
      }
      if (variant === 'starter collision') files['skeleton/Output.json'] = '{}';
      if (variant === 'root collision') descriptor.runtime.sourceRoots.push('output.json');
      files[path] = JSON.stringify(spec);
      files['project.json'] = JSON.stringify(descriptor);
      return indexProjectFiles(original.entry.id, original.entry.version, files);
    }

    it.each(['output.json', undefined])(
      'round-trips only an explicit submission file, independent of case names and output (%s)',
      async (submissionFile) => {
        const bundle = example(submissionFile);
        const m = manifest();
        const fetcher = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValueOnce(Response.json({ projects: [bundle] }));
        try {
          await attachClassroomProjects('cards', m, new Map());
          expect(m.requiredCapabilities!.includes(SUBMISSION_FILE_CAPABILITY)).toBe(
            !!submissionFile,
          );
          const zip = await archive(bundle);
          const [loaded] = await readClassroomProjects(zip, [bundle.entry]);
          for (const purpose of ['install', 'resolve'] as const) {
            const { project } = validateProjectPackage(loaded, purpose);
            const cases = project.evaluations.greeting.cases;
            expect(cases.map((item) => item.submissionFile)).toEqual([undefined, submissionFile]);
          }
          fetcher.mockClear();
          if (submissionFile) {
            const missing = structuredClone(m);
            missing.requiredCapabilities = m.requiredCapabilities!.filter(
              (id) => id !== SUBMISSION_FILE_CAPABILITY,
            );
            await expect(installClassroomProjects(zip, missing)).rejects.toThrow(
              SUBMISSION_FILE_CAPABILITY,
            );
            expect(fetcher).not.toHaveBeenCalled();
          }
          fetcher.mockResolvedValueOnce(
            Response.json({
              references: [
                { ...source().ref, assetId: 'installed', checksum: bundle.entry.checksum },
              ],
            }),
          );
          await installClassroomProjects(zip, m);
          expect(fetcher).toHaveBeenCalledOnce();
        } finally {
          fetcher.mockRestore();
        }
      },
    );
    it.each(['shared', 'no app'])('accepts an explicit submission with %s', (variant) => {
      expect(() => validateProjectPackage(example('output.json', variant))).not.toThrow();
    });
    it.each([
      '../out.json',
      'src/out.json',
      'src\\out.json',
      '.out.json',
      'a b.json',
      'out.py',
      'é.json',
    ])('rejects a non-portable submission filename (%s)', (path) => {
      expect(() => validateProjectPackage(example(path))).toThrow('Invalid evaluation resource');
    });
    it.each([
      'two files',
      'stdin',
      'starter collision',
      'root collision',
      'wrong hint',
      'exclusive',
      'legacy',
    ])('rejects unsupported result declarations (%s)', (variant) => {
      const bundle = example('output.json', variant);
      expect(() => validateProjectPackage(bundle)).toThrow('submission file');
      expect(() => validateProjectPackage(bundle, 'resolve')).toThrow('submission file');
    });
  });
  it('exports the Java-preview capability and rejects an archive without it before upload', async () => {
    const original = packageBuiltin(source('greeting-java'));
    const files = { ...original.files };
    const descriptor = JSON.parse(files['project.json']);
    descriptor.runtime.application = {
      title: 'Java preview',
      description: 'A declared main class',
      argv: ['java', '-cp', '/tmp/pbl-project-build', 'Greeting'],
      port: 8000,
      healthPath: '/api/health',
    };
    files['project.json'] = JSON.stringify(descriptor);
    const bundle = indexProjectFiles(original.entry.id, original.entry.version, files);
    const m = manifest();
    for (const scene of m.scenes)
      scene.content = {
        type: 'pbl',
        projectV3: { id: original.entry.id, version: original.entry.version },
      };
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ projects: [bundle] }));
    try {
      await attachClassroomProjects('java-course', m, new Map());
      expect(m.requiredCapabilities).toContain('pbl-v3-java-application@1');
      m.requiredCapabilities = m.requiredCapabilities!.filter(
        (c) => c !== 'pbl-v3-java-application@1',
      );
      fetcher.mockClear();
      await expect(installClassroomProjects(await archive(bundle), m)).rejects.toThrow(
        'Java application previews',
      );
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      fetcher.mockRestore();
    }
  });
  it('admits a Java application while retaining its registered Java runtime and sources', () => {
    const original = packageBuiltin(source('greeting-java'));
    const files = { ...original.files };
    const descriptor = JSON.parse(files['project.json']);
    descriptor.runtime.application = {
      title: 'Java preview',
      description: 'A declared Java main class',
      argv: ['java', '-cp', '/tmp/pbl-project-build', 'Greeting'],
      port: 8000,
      healthPath: '/api/health',
    };
    files['project.json'] = JSON.stringify(descriptor);
    const bundle = indexProjectFiles(original.entry.id, original.entry.version, files);
    expect(validateProjectPackage(bundle).project.application?.argv[0]).toBe('java');
    descriptor.runtime.application.argv = ['java', '-jar', 'arbitrary.jar'];
    files['project.json'] = JSON.stringify(descriptor);
    expect(() =>
      validateProjectPackage(indexProjectFiles(original.entry.id, original.entry.version, files)),
    ).toThrow();
  });
  it.each(['missing', 'text', 'duplicate', 'host-context'])(
    'rejects invalid assessment choice bindings: %s',
    (kind) => {
      const bundle = revised((files) => {
        const descriptor = JSON.parse(files['project.json']);
        const id = descriptor.definition.decisions[0].id;
        const resource = Object.values(descriptor.runtime.evaluations)[0] as string;
        const spec = JSON.parse(files[resource]);
        spec.decisionInputs =
          kind === 'missing' ? ['unknown'] : kind === 'duplicate' ? [id, id] : [id];
        if (kind === 'text')
          Object.assign(descriptor.definition.decisions[0], { responseType: 'text', options: [] });
        if (kind === 'host-context') spec.decisionContext = { [id]: 'concat' };
        files['project.json'] = JSON.stringify(descriptor);
        files[resource] = JSON.stringify(spec);
      });
      expect(() => validateProjectPackage(bundle)).toThrow();
    },
  );
  it.each(['selected', 'empty-evaluation', 'empty-application'])(
    'exports and requires decision-context capability while retaining old packages: %s',
    async (kind) => {
      const bundle = revised((files) => {
        const descriptor = JSON.parse(files['project.json']);
        const resource = Object.values(descriptor.runtime.evaluations)[0] as string;
        const spec = JSON.parse(files[resource]);
        if (kind === 'empty-application') {
          files['skeleton/src/app.py'] = 'print("Application")\n';
          descriptor.runtime.application = {
            title: 'Preview',
            description: 'Course application',
            argv: ['python3', 'src/app.py'],
            port: 8000,
            healthPath: '/',
            decisionIds: [],
          };
          files['project.json'] = JSON.stringify(descriptor);
        } else
          spec.decisionInputs =
            kind === 'empty-evaluation' ? [] : [descriptor.definition.decisions[0].id];
        files[resource] = JSON.stringify(spec);
      });
      expect(() => validateProjectPackage(bundle)).not.toThrow();
      const m = manifest();
      const fetcher = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(Response.json({ projects: [bundle] }));
      try {
        await attachClassroomProjects('choice-course', m, new Map());
        expect(m.requiredCapabilities).toContain(DECISION_CONTEXT_CAPABILITY);
        m.requiredCapabilities = m.requiredCapabilities!.filter(
          (id) => id !== DECISION_CONTEXT_CAPABILITY,
        );
        fetcher.mockClear();
        await expect(installClassroomProjects(await archive(bundle), m)).rejects.toThrow(
          'decision-context',
        );
        expect(fetcher).not.toHaveBeenCalled();
      } finally {
        fetcher.mockRestore();
      }
      expect(() => validateProjectPackage(packageBuiltin(source()))).not.toThrow();
    },
  );
  it.each(['prepare', 'case'])(
    'rejects package-supplied literal-argument metadata in %s',
    (location) => {
      const bundle = revised((files) => {
        const descriptor = JSON.parse(files['project.json']);
        const path = Object.values(descriptor.runtime.evaluations)[0] as string;
        const spec = JSON.parse(files[path]);
        if (location === 'prepare') spec.prepareLiteralArgIndexes = [0];
        else spec.cases[0].literalArgIndexes = [0];
        files[path] = JSON.stringify(spec);
      });
      expect(() => validateProjectPackage(bundle)).toThrow('Invalid evaluation resource');
      expect(() => validateProjectPackage(bundle, 'resolve')).toThrow(
        'Invalid evaluation resource',
      );
    },
  );
  it.each([undefined, 'choice'])(
    'rejects an empty choice decision (%s) while retaining open text decisions',
    (responseType) => {
      const change = (type: string | undefined) =>
        revised((files) => {
          const descriptor = JSON.parse(files['project.json']);
          Object.assign(descriptor.definition.decisions[0], { responseType: type, options: [] });
          files['project.json'] = JSON.stringify(descriptor);
        });
      expect(() => validateProjectPackage(change(responseType))).toThrow('choice decision');
      expect(() => validateProjectPackage(change('text'))).not.toThrow();
    },
  );
  it.each(['empty-choice', 'quiz-feedback'])(
    'keeps installed %s packages readable/exportable but rejects their new admission',
    async (kind) => {
      const bundle = revised((files) => {
        const spec = JSON.parse(files['project.json']);
        if (kind === 'empty-choice') spec.definition.decisions[0].options = [];
        else spec.definition.milestones[0].quiz[0].optionFeedback = ['Only one hint'];
        files['project.json'] = JSON.stringify(spec);
      });
      expect(() => validateProjectPackage(bundle)).toThrow();
      expect(validateProjectPackage(bundle, 'resolve').bundle).toEqual(bundle);
      const m = manifest();
      const fetcher = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(Response.json({ projects: [bundle] }));
      try {
        const files = new Map<string, Blob>();
        await attachClassroomProjects('installed-course', m, files);
        expect(m.pblProjects).toEqual([bundle.entry]);
        fetcher.mockClear();
        await expect(installClassroomProjects(await archive(bundle), m)).rejects.toThrow(
          'Invalid project definition',
        );
        expect(fetcher).not.toHaveBeenCalled();
        const tampered = structuredClone(bundle);
        tampered.files['docs/0.md'] = 'changed without reindexing';
        expect(() => validateProjectPackage(tampered, 'resolve')).toThrow('checksum');
      } finally {
        fetcher.mockRestore();
      }
    },
  );
  it.each([
    [' ', ' Why this rule? ', undefined, 'Why this rule?'],
    [' Your rule ', { legacy: true }, 'Your rule', undefined],
    ['x'.repeat(81), 'y'.repeat(80), undefined, 'y'.repeat(80)],
  ])(
    'reads decision labels independently on install and reload (%#)',
    (answer, reason, expectedAnswer, expectedReason) => {
      const bundle = revised((files) => {
        const descriptor = JSON.parse(files['project.json']);
        Object.assign(descriptor.definition.decisions[0], {
          responseType: 'text',
          requiresRationale: true,
          responseLabel: answer,
          rationaleLabel: reason,
        });
        files['project.json'] = JSON.stringify(descriptor);
      });
      for (const purpose of ['install', 'resolve'] as const) {
        const { project } = validateProjectPackage(bundle, purpose);
        const decision = project.definition.decisions[0]!;
        expect(decision.responseLabel).toBe(expectedAnswer);
        expect(decision.rationaleLabel).toBe(expectedReason);
        expect(project.coursePackage!.bundle.files['project.json']).toBe(
          bundle.files['project.json'],
        );
      }
    },
  );
  it('round-trips a role voice and ignores malformed legacy voice metadata on its own role', async () => {
    const voice = { providerId: 'custom-tts-studio', modelId: 'studio-v1', voiceId: 'guide' };
    const bundle = revised((files) => {
      const descriptor = JSON.parse(files['project.json']);
      descriptor.definition.agents.mentor.voiceConfig = voice;
      descriptor.definition.agents.planner.voiceConfig = { ...voice, voiceId: ' ' };
      descriptor.definition.agents.coder.voiceConfig = { ...voice, baseUrl: 'not a voice field' };
      files['project.json'] = JSON.stringify(descriptor);
    });
    const [loaded] = await readClassroomProjects(await archive(bundle), [bundle.entry]);
    for (const purpose of ['install', 'resolve'] as const) {
      const { project } = validateProjectPackage(loaded, purpose);
      const { mentor, discussion, planner, coder } = project.definition.agents;
      expect(mentor.voiceConfig).toEqual(voice);
      expect(discussion.voiceConfig).toBeUndefined();
      expect(planner.voiceConfig).toBeUndefined();
      expect(coder.voiceConfig).toBeUndefined();
      expect(project.coursePackage?.bundle).toEqual(bundle);
    }
  });
  it('retains the pre-existing quiz answer range guard on both installation and resolution', () => {
    const bundle = revised((files) => {
      const spec = JSON.parse(files['project.json']);
      spec.definition.milestones[0].quiz[0].answer = 99;
      files['project.json'] = JSON.stringify(spec);
    });
    expect(() => validateProjectPackage(bundle)).toThrow();
    expect(() => validateProjectPackage(bundle, 'resolve')).toThrow('Invalid quiz answer');
  });
  it('round-trips public Hero metadata with its own capability and rejects missing declarations before upload', async () => {
    const hero = {
      description: 'Public entrance copy',
      gains: ['Choose and verify'],
      instructorName: 'Guide',
    };
    const bundle = revised((files) => {
      const descriptor = JSON.parse(files['project.json']);
      descriptor.definition.presentation = { hero };
      files['project.json'] = JSON.stringify(descriptor);
    });
    expect(validateProjectPackage(bundle).project.definition.presentation).toEqual({ hero });
    const m = manifest();
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const input = JSON.parse(init!.body as string);
      return Response.json(
        input.action === 'install'
          ? {
              references: [
                { ...source().ref, assetId: 'installed', checksum: bundle.entry.checksum },
              ],
            }
          : { projects: input.refs.map(() => bundle) },
      );
    });
    try {
      await attachClassroomProjects('course', m, new Map());
      expect(m.requiredCapabilities).toContain(PRESENTATION_CAPABILITY);
      const zip = await archive(bundle);
      expect((await readClassroomProjects(zip, [bundle.entry]))[0].files).toEqual(bundle.files);
      const undeclared = structuredClone(m);
      undeclared.requiredCapabilities = ['pbl-v3-projects@1'];
      fetcher.mockClear();
      await expect(installClassroomProjects(zip, undeclared)).rejects.toThrow(
        PRESENTATION_CAPABILITY,
      );
      expect(fetcher).not.toHaveBeenCalled();
      await installClassroomProjects(zip, m);
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      fetcher.mockRestore();
    }
  });
  it('opts into applications only through a profile-bound starter entrypoint', () => {
    const app = {
      title: 'My application',
      description: 'Add and remove items.',
      argv: ['python3', 'src/app.py', '--port', '8000'],
      port: 8000,
      healthPath: '/api/items',
    };
    const withApplication = (change: (application: typeof app) => void = () => {}) =>
      revised((files) => {
        files['skeleton/src/app.py'] = 'print("Application")\n';
        const spec = JSON.parse(files['project.json']);
        spec.runtime.application = structuredClone(app);
        change(spec.runtime.application);
        files['project.json'] = JSON.stringify(spec);
      });
    expect(validateProjectPackage(withApplication()).project.application).toEqual(app);
    for (const decisionIds of [['unknown'], ['format', 'format']]) {
      const invalid = revised((files) => {
        files['skeleton/src/app.py'] = 'print("Application")\n';
        const descriptor = JSON.parse(files['project.json']);
        descriptor.runtime.application = { ...app, decisionIds };
        files['project.json'] = JSON.stringify(descriptor);
      });
      expect(() => validateProjectPackage(invalid)).toThrow('decision labels');
    }
    for (const change of [
      (a: typeof app) => {
        a.argv = ['python3', '-c', 'print("bypass")'];
      },
      (a: typeof app) => {
        a.argv = ['sh', 'src/app.py'];
      },
      (a: typeof app) => {
        a.argv = ['python3', '../outside.py'];
      },
      (a: typeof app) => {
        a.port = 49983;
      },
      (a: typeof app) => {
        a.healthPath = 'https://elsewhere.test';
      },
    ])
      expect(() => validateProjectPackage(withApplication(change))).toThrow();
    expect(validateProjectPackage(packageBuiltin(source())).project.application).toBeUndefined();
  });
  it('rejects final application commands beyond provider bytes, including quoting and encoded paths', () => {
    for (const oversized of ['argv', 'paths']) {
      const bundle = revised((files) => {
        files['skeleton/app.py'] = 'pass\n';
        const spec = JSON.parse(files['project.json']);
        spec.runtime.application = {
          title: 'App',
          description: 'Try the saved source.',
          argv: ['python3', 'app.py', ...Array.from({ length: 30 }, () => "'".repeat(400))],
          port: 8000,
          healthPath: '/',
        };
        if (oversized === 'paths') {
          spec.runtime.application.argv = ['python3', 'app.py'];
          for (let i = 0; i < 180; i++) files[`skeleton/${'long'.repeat(50)}${i}.py`] = 'pass\n';
        }
        files['project.json'] = JSON.stringify(spec);
      });
      expect(() => validateProjectPackage(bundle)).toThrow('32 KiB command limit');
    }
  });
  it('installs only the current samples and rejects obsolete or incomplete learning structures', () => {
    for (const id of ['greeting-python-lab', 'greeting-java'])
      expect(() => installedProject({ id, version: '1.0.0' })).toThrow('not installed');
    for (const field of [
      'optional',
      'exploration',
      'missing recap',
      'wrong order',
      'release',
      'onboarding',
      'intro',
    ])
      expect(() =>
        validateProjectPackage(
          revised((files) => {
            const spec = JSON.parse(files['project.json']);
            const milestone = spec.definition.milestones[0];
            if (field === 'optional') milestone.optional = true;
            else if (field === 'exploration')
              milestone.stages[3].exploration = { introduction: 'Explore' };
            else if (field === 'missing recap') milestone.stages.pop();
            else if (field === 'wrong order') milestone.stages.reverse();
            else if (field === 'release')
              spec.definition.completionMode = 'awaiting_more_milestones';
            else if (field === 'onboarding') spec.definition.releaseOnboardings = [];
            else spec.teaching[0].stage = 'intro:-1';
            files['project.json'] = JSON.stringify(spec);
          }),
        ),
      ).toThrow();
    expect(packageBuiltin(source()).files['project.json']).not.toContain('intro:-1');
  });
  it.each(['greeting-python', 'greeting-python-lab', 'greeting-java'])(
    'round-trips %s through ZIP without catalog resolution',
    async (id) => {
      const bundle = packageBuiltin(source(id));
      const [loaded] = await readClassroomProjects(await archive(bundle), [bundle.entry]);
      const { project } = validateProjectPackage(loaded);
      expect(project.definition).toEqual({
        ...source(id).definition,
        paths: { ...source(id).definition.paths, requirements: 'docs', pedagogy: 'skills' },
      });
      expect(project.files).toEqual(source(id).files);
      expect(project.evaluations).toEqual(JSON.parse(JSON.stringify(source(id).evaluations)));
      expect(loaded).toEqual(bundle);
      expect(
        Object.keys(project.files).some((path) => /^(skills|docs|tests|rubric)\//.test(path)),
      ).toBe(false);
    },
  );
  it('consumes the packaged Skill and only its role/stage reference materials', () => {
    const bundle = revised((files) => {
      files['skills/0/A-teach.md'] = 'COURSE-SPECIFIC TEACHING';
      files['docs/0.md'] = 'ACTIVE REFERENCE';
      files['docs/1.md'] = 'FUTURE REFERENCE';
    });
    const { project } = validateProjectPackage(bundle);
    const stage = project.definition.milestones[0].stages[0];
    const skill = packagedStageSkill(project, stage, 'greeting:0', 'discussion');
    // The step's shared Skill is kept apart from its sections, which keep their declared order.
    expect(skill.root).toBe(bundle.files['skills/0/SKILL.md']);
    expect(skill.root).toBeTruthy();
    expect(skill.sections).toEqual([
      { name: 'A-teach.md', text: 'COURSE-SPECIFIC TEACHING' },
      { name: 'B-dialogue.md', text: bundle.files['skills/0/B-dialogue.md'] },
    ]);
    expect(skill.documents).toEqual([{ path: 'docs/0.md', text: 'ACTIVE REFERENCE' }]);
    expect(JSON.stringify(skill)).not.toContain('FUTURE REFERENCE');
    expect(() => packagedStageSkill(project, stage, 'greeting:0', 'coder')).toThrow('unavailable');
    // Tests and the quiz have no tutor of their own, so a package binds no guidance to them.
    const milestone = project.definition.milestones[0];
    for (const index of [4, 5])
      expect(
        packagedStageSkill(project, milestone.stages[index], `greeting:${index}`, 'mentor'),
      ).toEqual({ root: '', sections: [], documents: [] });
  });
  it('selects both original discussion bindings and keeps the pinned archive and other roles separate', () => {
    const original = validateProjectPackage(
      revised((files) => {
        files['docs/0.md'] = 'Guided concepts';
        files['docs/1.md'] = 'Engineering choices';
        files['docs/2.md'] = 'Planning reference';
      }),
    ).project;
    const project = fourStageStudyProject(original);
    expect(project.coursePackage).toBe(original.coursePackage);
    expect(original.definition.milestones[0].stages).toHaveLength(7);
    const stages = project.definition.milestones[0].stages;
    expect(stages).toHaveLength(4);
    const discussion = packagedStageSkill(project, stages[0], 'greeting:0', 'discussion');
    expect(discussion.documents.map((doc) => doc.text)).toEqual([
      'Guided concepts',
      'Engineering choices',
    ]);
    const planner = packagedStageSkill(project, stages[1], 'greeting:1', 'planner');
    expect(planner.documents.map((doc) => doc.text)).toEqual(['Planning reference']);
    expect(() => packagedStageSkill(project, stages[0], 'greeting:0', 'coder')).toThrow();
  });
  it('round-trips a natively authored four-stage project with the complete optional learning sequence', () => {
    const native = fourStageStudyProject(source());
    const project = validateProjectPackage(packageBuiltin(native)).project;
    expect(fourStageStudyProject(project)).toBe(project);
    const milestone = project.definition.milestones[0];
    const skill = packagedStageSkill(project, milestone.stages[0], 'greeting:0', 'discussion');
    expect(skill.sections.map((item) => item.name)).toEqual([
      'A-teach.md',
      'B-dialogue.md',
      'A-decide.md',
    ]);
    expect(skill.root).toContain('as they arise');
  });
  it('returns package sections in the order the package declares them', () => {
    const bundle = revised((files) => {
      const spec = JSON.parse(files['project.json']);
      spec.teaching[0].sections.reverse();
      files['project.json'] = JSON.stringify(spec);
    });
    const { project } = validateProjectPackage(bundle);
    const stage = project.definition.milestones[0].stages[0];
    expect(
      packagedStageSkill(project, stage, 'greeting:0', 'discussion').sections.map(
        (section) => section.name,
      ),
    ).toEqual(['B-dialogue.md', 'A-teach.md']);
  });
  it('accepts bound teaching documents beyond the former prompt budget', () => {
    expect(() =>
      validateProjectPackage(
        revised((files) => {
          files['docs/1.md'] = 'large course reference\n'.repeat(8000);
        }),
      ),
    ).not.toThrow();
  });
  it.each([
    'systemPrompt',
    'commonRules',
    'goal',
    'title',
    'contract',
    'intro',
    'decision',
    'remediation',
    'starter plan',
    'combined fields',
    'project title',
    'language',
    'milestone teaching',
  ])('accepts large package-controlled %s without an arbitrary teaching prompt budget', (field) => {
    const bundle = revised((files) => {
      const spec = JSON.parse(files['project.json']);
      const large = 'course-controlled text '.repeat(2000);
      const milestone = spec.definition.milestones[0];
      if (field === 'project title') spec.definition.title = large;
      else if (field === 'language') spec.definition.language = large;
      else if (field === 'milestone teaching')
        milestone.teaching = { purpose: large, concepts: ['concept'] };
      else if (field === 'starter plan') files['skeleton/PLAN.md'] = large;
      else if (field === 'combined fields') {
        spec.definition.agents.mentor.systemPrompt = 'x'.repeat(8000);
        spec.definition.agents.commonRules = 'x'.repeat(8000);
        spec.definition.intro.say = 'x'.repeat(8000);
        milestone.goal = 'x'.repeat(8000);
      } else if (field === 'systemPrompt') spec.definition.agents.mentor.systemPrompt = large;
      else if (field === 'commonRules') spec.definition.agents.commonRules = large;
      else if (field === 'goal' || field === 'title' || field === 'contract')
        milestone[field] = large;
      else if (field === 'intro') spec.definition.intro.say = large;
      else if (field === 'decision') spec.definition.decisions[0].options[0].summary = large;
      else {
        // Only the failed-test teaching path reads this contract.
        for (const stage of milestone.stages)
          if ('reads' in stage)
            stage.reads = stage.reads.filter((read: string) => read !== 'contract');
        milestone.contract = large;
      }
      files['project.json'] = JSON.stringify(spec);
    });
    expect(() => validateProjectPackage(bundle)).not.toThrow();
  });
  it('counts package-derived evaluation feedback duplicated in failure tutoring', () => {
    const bundle = revised((files) => {
      const spec = JSON.parse(files['project.json']);
      spec.definition.agents.coder.systemPrompt = 'x'.repeat(17_000);
      const name = spec.runtime.evaluations.greeting;
      const evaluation = JSON.parse(files[name]);
      evaluation.cases = Array.from({ length: 40 }, (_, i) => ({
        id: `case-${i}`,
        label: 'y'.repeat(160),
        argv: ['python3'],
        stdout: '',
      }));
      files[name] = JSON.stringify(evaluation);
      files['project.json'] = JSON.stringify(spec);
    });
    expect(() => validateProjectPackage(bundle)).not.toThrow();
  });
  it('preserves large metadata that never enters a teaching prompt', () => {
    const bundle = revised((files) => {
      const spec = JSON.parse(files['project.json']);
      spec.definition.agents.mentor.teachingSystemPrompt = 'x'.repeat(40_000);
      spec.definition.milestones[0].quiz[0].explain = 'x'.repeat(40_000);
      files['project.json'] = JSON.stringify(spec);
    });
    expect(validateProjectPackage(bundle).bundle).toEqual(bundle);
  });
  it.each(['combined documents', 'repeated root Skill', 'JSON escapes', 'UTF-8'])(
    'counts %s in the per-stage teaching budget',
    (kind) => {
      const bundle = revised((files) => {
        const spec = JSON.parse(files['project.json']);
        const binding = spec.teaching[1];
        if (kind === 'combined documents') {
          files['docs/1.md'] = 'x'.repeat(20_000);
          files['docs/extra.md'] = 'y'.repeat(20_000);
          binding.documents.push('docs/extra.md');
        } else if (kind === 'repeated root Skill') {
          files[binding.entrypoint] = 'x'.repeat(3000);
          binding.sections = Array.from({ length: 16 }, (_, i) => {
            const name = `${String.fromCharCode(65 + i)}-teach.md`;
            const path = `skills/1/${name}`;
            files[path] = '';
            return { name, path };
          });
        } else files['docs/1.md'] = kind === 'UTF-8' ? '课'.repeat(11_000) : '"\n'.repeat(9000);
        files['project.json'] = JSON.stringify(spec);
      });
      expect(() => validateProjectPackage(bundle)).not.toThrow();
    },
  );
  it('preserves large bound references while retaining package file-size validation', () => {
    const bundle = revised((files) => {
      files['docs/1.md'] = 'x'.repeat(64 * 1024);
    });
    expect(validateProjectPackage(bundle).bundle.files['docs/1.md']).toHaveLength(64 * 1024);
    const oversized = revised((files) => {
      files['docs/1.md'] = 'x'.repeat(512 * 1024 + 1);
    });
    expect(() => validateProjectPackage(oversized)).toThrow();
  });
  it('rejects corrupt, missing, unsafe, excessive and unsupported resources before installation', () => {
    const bundle = packageBuiltin(source());
    const corrupt = structuredClone(bundle);
    corrupt.files['skeleton/PLAN.md'] = 'tampered';
    expect(() => validateProjectPackage(corrupt)).toThrow('checksum');
    const missing = structuredClone(bundle);
    delete missing.files['project.json'];
    expect(() => validateProjectPackage(missing)).toThrow('index');
    for (const path of [
      'skeleton/../secret',
      '/skeleton/secret',
      'skills/\\secret',
      'docs/.hidden',
      'docs/x\0y',
    ]) {
      expect(() =>
        validateProjectPackage(
          revised((files) => {
            files[path] = 'bad';
          }),
        ),
      ).toThrow();
    }
    expect(() =>
      validateProjectPackage(
        revised((files) => {
          files['docs/big.md'] = 'x'.repeat(512 * 1024 + 1);
        }),
      ),
    ).toThrow();
    expect(() =>
      validateProjectPackage(
        revised((files) => {
          const spec = JSON.parse(files['project.json']);
          spec.runtime.profile = 'maven';
          files['project.json'] = canonicalJson(spec);
        }),
      ),
    ).toThrow('runtime profile');
    expect(() =>
      validateProjectPackage(
        revised((files) => {
          delete files['skills/1/A-decide.md'];
        }),
      ),
    ).toThrow('Missing');
    expect(() =>
      validateProjectPackage(
        revised((files) => {
          const spec = JSON.parse(files['project.json']);
          spec.runtime.sourceRoots = ['tests'];
          files['project.json'] = canonicalJson(spec);
        }),
      ),
    ).toThrow('private');
  });
  it.each(['skeleton/src', 'tests/greeting.json/extra.txt'])(
    'rejects files that conflict with resource directories: %s',
    (name) => {
      expect(() =>
        validateProjectPackage(
          revised((files) => {
            files[name] = 'conflicting file';
          }),
        ),
      ).toThrow('Project file conflicts with a resource directory');
    },
  );
  it.each(['src/greeting.py', 'src/greeting.py/nested'])(
    'rejects source roots that name or descend from a starter file: %s',
    (root) => {
      expect(() =>
        validateProjectPackage(
          revised((files) => {
            const spec = JSON.parse(files['project.json']);
            spec.runtime.sourceRoots = [root];
            files['project.json'] = JSON.stringify(spec);
          }),
        ),
      ).toThrow('Source root must be a directory');
    },
  );
  it('bounds the complete evaluation command, including private resources and its runtime UUID', () => {
    const bundle = packageBuiltin(source('greeting-python'));
    const { project } = validateProjectPackage(bundle);
    const spec = evaluationFor(project, 'greeting');
    const requestId = '12345678-1234-1234-1234-123456789012';
    const commandBytes = (padding: number) =>
      Buffer.byteLength(
        evaluationCommand(
          { ...spec, resources: { ...spec.resources, 'tests/padding.txt': 'x'.repeat(padding) } },
          requestId,
        ),
      );
    const privateBytes = Object.values(spec.resources!).reduce(
      (total, text) => total + Buffer.byteLength(text),
      0,
    );
    let accepted = 0,
      rejected = 24 * 1024 - privateBytes;
    expect(commandBytes(rejected)).toBeGreaterThan(MAX_COMMAND_BYTES);
    while (rejected - accepted > 1) {
      const candidate = Math.floor((accepted + rejected) / 2);
      if (commandBytes(candidate) <= MAX_COMMAND_BYTES) accepted = candidate;
      else rejected = candidate;
    }
    const padded = (padding: number) =>
      indexProjectFiles(bundle.entry.id, bundle.entry.version, {
        ...bundle.files,
        'tests/padding.txt': 'x'.repeat(padding),
      });
    const acceptedProject = validateProjectPackage(padded(accepted)).project;
    expect(
      Buffer.byteLength(evaluationCommand(evaluationFor(acceptedProject, 'greeting'), requestId)),
    ).toBeLessThanOrEqual(MAX_COMMAND_BYTES);
    expect(() => validateProjectPackage(padded(rejected))).toThrow(
      'Evaluation exceeds the sandbox 32 KiB command limit',
    );
  });
  it('counts UTF-8 bytes in generated build commands before accepting a package', () => {
    const withBuildPaths = (characters: number) =>
      revised((files) => {
        const spec = JSON.parse(files['project.json']);
        spec.runtime.buildSources = Array.from(
          { length: 128 },
          (_, index) => `src/${'课'.repeat(characters)}${index}.py`,
        );
        for (const name of spec.runtime.buildSources) files[`skeleton/${name}`] = '';
        files['project.json'] = JSON.stringify(spec);
      });
    const { project } = validateProjectPackage(withBuildPaths(70));
    expect(Buffer.byteLength(project.buildCommand!)).toBeLessThanOrEqual(MAX_COMMAND_BYTES);
    expect(() => validateProjectPackage(withBuildPaths(100))).toThrow(
      'Build sources exceed the sandbox 32 KiB command limit',
    );
  });
  it('rejects ZIP traversal, symlinks, extra files and false size indexes before decompression', async () => {
    const bundle = packageBuiltin(source());
    for (const mode of ['traversal', 'symlink', 'extra', 'size']) {
      const zip = new JSZip();
      for (const [name, text] of Object.entries(bundle.files))
        zip.file(`${bundle.entry.root}/${name}`, text);
      const entry = structuredClone(bundle.entry);
      if (mode === 'traversal') zip.file(`${bundle.entry.root}/docs/../escape`, 'bad');
      if (mode === 'extra') zip.file(`${bundle.entry.root}/docs/extra.md`, 'bad');
      if (mode === 'symlink')
        zip.file(`${bundle.entry.root}/skeleton/PLAN.md`, '', { unixPermissions: 0o120777 });
      if (mode === 'size') entry.files['project.json'].size = 0;
      const loaded = await JSZip.loadAsync(
        await zip.generateAsync({ type: 'uint8array', platform: 'UNIX' }),
      );
      await expect(readClassroomProjects(loaded, [entry])).rejects.toThrow();
    }
  });
  it('exports deduplicated bindings, imports them and re-exports identical pinned resources', async () => {
    const bundle = packageBuiltin(source()),
      m = manifest(),
      files = new Map<string, Blob>();
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const input = JSON.parse(init!.body as string);
      if (input.action === 'install')
        return Response.json({
          references: [
            {
              id: bundle.entry.id,
              version: bundle.entry.version,
              assetId: 'installed-template',
              checksum: bundle.entry.checksum,
            },
          ],
        });
      return Response.json({ projects: input.refs.map(() => bundle) });
    });
    try {
      await attachClassroomProjects('original', m, files);
      expect(m.formatVersion).toBe(2);
      expect(m.requiredCapabilities).toEqual(['pbl-v3-projects@1']);
      expect(m.pblProjects).toHaveLength(1);
      expect(files.size).toBe(Object.keys(bundle.files).length);
      const first = structuredClone(m);
      const zip = await archive(bundle);
      await installClassroomProjects(zip, m);
      expect(m.scenes[0].content).toMatchObject({ projectV3: { assetId: 'installed-template' } });
      await attachClassroomProjects('imported', m, new Map());
      expect(m).toEqual(first);
      expect(JSON.stringify(m)).not.toContain('installed-template');
    } finally {
      fetcher.mockRestore();
    }
  });
  it('declares written decision capabilities and rejects an undeclared archive before uploading it', async () => {
    const bundle = revised((files) => {
      const spec = JSON.parse(files['project.json']);
      spec.definition.decisions[0].requiresRationale = true;
      spec.definition.decisions[0].responseType = 'text';
      spec.definition.decisions[0].options = [];
      spec.definition.decisions[0].responseLabel = 'Your rule';
      spec.definition.decisions[0].rationaleLabel = 'Why this rule works';
      files['project.json'] = JSON.stringify(spec);
    });
    const m = manifest();
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const input = JSON.parse(init!.body as string);
      if (input.action === 'install') {
        expect(input.projects).toEqual([bundle]);
        return Response.json({
          references: [
            { ...source().ref, assetId: 'installed-template', checksum: bundle.entry.checksum },
          ],
        });
      }
      return Response.json({ projects: input.refs.map(() => bundle) });
    });
    try {
      await attachClassroomProjects('original', m, new Map());
      expect(m.requiredCapabilities).toEqual(['pbl-v3-projects@1', DECISION_RESPONSE_CAPABILITY]);
      const zip = await archive(bundle);
      const undeclared = structuredClone(m);
      undeclared.requiredCapabilities = ['pbl-v3-projects@1'];
      fetcher.mockClear();
      await expect(installClassroomProjects(zip, undeclared)).rejects.toThrow(
        DECISION_RESPONSE_CAPABILITY,
      );
      expect(fetcher).not.toHaveBeenCalled();
      await installClassroomProjects(zip, m);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(m.scenes[0].content).toMatchObject({ projectV3: { checksum: bundle.entry.checksum } });
    } finally {
      fetcher.mockRestore();
    }
  });
  it.each(['{', 'null', '{}', '{"definition":{"decisions":[]}}'])(
    'rejects malformed descriptors through a validation error before installing: %s',
    async (descriptor) => {
      const bundle = revised((files) => {
        files['project.json'] = descriptor;
      });
      const m = manifest();
      m.formatVersion = 2;
      m.requiredCapabilities = ['pbl-v3-projects@1'];
      m.pblProjects = [bundle.entry];
      const fetcher = vi.spyOn(globalThis, 'fetch');
      try {
        await expect(installClassroomProjects(await archive(bundle), m)).rejects.toThrow(
          /Invalid (JSON|project definition)/,
        );
        expect(fetcher).not.toHaveBeenCalled();
      } finally {
        fetcher.mockRestore();
      }
    },
  );
  it('rejects unsupported formats/capabilities and unbound references; preserves ordinary v1 archives', () => {
    expect(() => validateClassroomPackageCompatibility(manifest())).not.toThrow();
    expect(() =>
      validateClassroomPackageCompatibility({ ...manifest(), formatVersion: 9 }),
    ).toThrow('version');
    expect(() =>
      validateClassroomPackageCompatibility({ ...manifest(), requiredCapabilities: ['unknown'] }),
    ).toThrow('capabilities');
    expect(() => bindPackageReferences(manifest().scenes, new Map())).toThrow('packaged');
    expect(
      validatePBLContent({ type: 'pbl', projectV3: { id: 'x', version: '1', assetId: 'a' } }).valid,
    ).toBe(false);
    expect(
      isPBLV3Reference({ id: 'x', version: '1', assetId: 'a', checksum: 'a'.repeat(64) }),
    ).toBe(true);
  });
  it('enumerates project assets per scene for copy/delete/collection reference maintenance', () => {
    const scenes = ['a', 'b'].map((id) => ({
      id,
      stageId: 'course',
      type: 'pbl' as const,
      title: id,
      order: 0,
      content: {
        type: 'pbl' as const,
        projectV3: { id: 'x', version: '1', assetId: 'asset', checksum: 'a'.repeat(64) },
      },
    }));
    const result = enumerateAssetManifest({ stage: {}, scenes });
    expect(result.entries).toEqual([{ ref: 'asset', kind: 'pbl-project' }]);
    expect(result.referenceCounts.get('asset')).toBe(2);
  });
  it
    .runIf(process.env.PBL_PACKAGE_TOOLCHAINS === '1')
    .each(['greeting-python-lab', 'greeting-java'])(
    'executes the imported %s profile and private evaluation resources',
    async (id) => {
      const bundle = packageBuiltin(source(id));
      if (id === 'greeting-python-lab') {
        bundle.files['tests/check.py'] =
          'import sys,os\nsys.path.insert(0,os.path.join(os.getcwd(),"src"))\nfrom greeting import greet\nprint(greet("  Ada  "))\n';
        bundle.files['rubric/expected.txt'] = 'Hello, Ada!';
        bundle.files['tests/normalize.json'] = JSON.stringify({
          cases: [
            {
              id: 'private-resource',
              argv: ['python3', '{resources}/tests/check.py'],
              stdout: 'Hello, Ada!\n',
            },
          ],
        });
      }
      const { project } = validateProjectPackage(
        indexProjectFiles(bundle.entry.id, bundle.entry.version, bundle.files),
      );
      const dir = await mkdtemp(join(tmpdir(), 'pbl-package-profile-'));
      try {
        for (const [path, text] of Object.entries(project.files)) {
          await mkdir(dirname(join(dir, path)), { recursive: true });
          await writeFile(join(dir, path), text);
        }
        const java = id === 'greeting-java';
        await writeFile(
          join(dir, java ? 'src/Greeting.java' : 'src/greeting.py'),
          java
            ? 'public class Greeting { public static void main(String[] args) { System.out.println("Hello, " + args[0].trim() + "!"); } }'
            : 'def greet(name):\n    return f"Hello, {name.strip()}!"\n',
        );
        await promisify(execFile)('/bin/sh', ['-c', project.buildCommand!], { cwd: dir });
        const spec = evaluationFor(project, 'normalize');
        const { stdout } = await promisify(execFile)(
          '/bin/sh',
          ['-c', evaluationCommand(spec, 'package-eval')],
          { cwd: dir },
        );
        expect(evaluationPassed(spec, 'package-eval', stdout)).toBe(true);
        expect(spec.resources).not.toHaveProperty('tests/normalize.json');
        expect(spec.resources).not.toHaveProperty('rubric/expected.txt');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
