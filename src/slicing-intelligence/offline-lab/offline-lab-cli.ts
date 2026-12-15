import * as fs from 'fs';
import http from 'http';
import * as path from 'path';
import { AutoPerformanceTunerService } from './auto-perf-tuner.service';
import { startOfflineLabDashboardServer } from './dashboard-server';
import { verifyAndRecoverLegacyWorkspace } from './global-workload-scheduler.service';
import { MultiContextMatrixService } from './multi-context-matrix.service';
import type { ArtifactRetentionMode } from './offline-lab-contracts';
import { OfflineLabRunner } from './offline-lab-runner.service';
import { OfflineLabWorkerDaemon } from './worker-daemon';

/**
 * Standalone Portable Offline Virtual Slicing Lab CLI (Phase 11 Addendum — Section 9).
 *
 * Works 100% offline on ANY target machine with Node 22 + OrcaSlicer 2.3.0 (ZERO NestJS,
 * ZERO PostgreSQL, ZERO Internet, ZERO IDE, ZERO LLM required for runner commands!).
 *
 * Host commands (`export-package`, `import-results`) lazy-load PostgreSQL only when invoked on the host.
 */

function parseCliArgs(argv: string[]): { command: string; flags: Record<string, string | boolean> } {
  const command = argv[0] ?? 'help';
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return { command, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string, fallback = ''): string {
  const v = flags[key];
  return typeof v === 'string' ? v : fallback;
}

function numFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback?: number,
): number | undefined {
  const v = flags[key];
  if (typeof v !== 'string') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function writeLine(text: string): void {
  process.stdout.write(`${text}\n`);
}

function printHelp(): void {
  writeLine(`
Portable Offline Virtual Slicing Lab CLI (v11.0.0)

Offline Runner Commands (ZERO network / ZERO PostgreSQL / ZERO LLM):
  vpqe-benchmark --out <empty-dir> (experimental: 9 real slices, planar/ZAA/fine-layer upper-envelope comparison)
  vpqe-analyze   --stl <file> --gcode <file> --translation <x,y,z> --out <report.json> [--resolution 0.2] [--tolerance 0.1]
  vpqe-surface   --stl <file> --gcode <file> --translation <x,y,z> --out <report.json> [--resolution 0.5] [--search 0.5] [--tolerance 0.1]
  vpqe-surface-benchmark --evidence <existing-vpqe-benchmark-dir> --out <empty-dir>
  scan            --config <lab-config.json> --workspace <dir> [--json]   (dry-run: auto-discover models/, catalog & plan)
  run             --config <lab-config.json> --workspace <dir> [--concurrency N] [--stop-after N]
  import-package  --package <pkg.zip> --workspace <dir> [--retention MINIMAL|SELECTIVE|FULL] [--max-candidates N]
  start           --workspace <dir> [--concurrency N] [--max-memory-mb N] [--stop-after N] [--worker-url URL]
  resume          --workspace <dir> [--concurrency N] [--max-memory-mb N] [--stop-after N] [--worker-url URL]
  pause           --workspace <dir>
  cancel          --workspace <dir>
  status          --workspace <dir> [--json]
  retention       --workspace <dir> --mode MINIMAL|SELECTIVE|FULL [--max-gcodes N]
  export-results  --workspace <dir> --out <results.zip> [--partial]
  replay          --workspace <dir> --experiment <expId> [--worker-url URL]
  serve-status    --workspace <dir> [--port 6099]   (local 127.0.0.1 read-only status page)

Host Machine Commands (connect to Host PostgreSQL when DATABASE_URL is set):
  export-context  --config <lab-config.json> --out <host-context-snapshot.zip> [--no-db]
  export-package  --config <lab-config.json> --out <experiment-package.zip> [--no-db]
  import-results  --results <experiment-results.zip> [--quarantine-dir <dir>] [--artifacts-dir <dir>]
`);
}

function formatStatusText(st: ReturnType<OfflineLabRunner['getStatus']>): string {
  const lines = [
    `=== Portable Offline Virtual Slicing Lab Status ===`,
    `Workspace:     ${st.workspaceDir}`,
    `Batch ID:      ${st.batchId ?? '(none)'} | Package: ${st.packageId ?? '(none)'}`,
    `Status:        ${st.status.toUpperCase()} | Machine: ${st.runnerMachineId}`,
    `Retention:     ${st.retentionPolicy ? `${st.retentionPolicy.mode} (max ${st.retentionPolicy.maxRetainedGcodesPerModel}/model)` : 'n/a'}`,
    `Models:        ${st.modelsCompleted}/${st.modelsTotal} completed (${st.modelsRunning} running)`,
    `Experiments:   ${st.experimentsCommitted} committed (${st.uniqueEffectiveExperiments} unique effective, ${st.failuresRecorded} failures/excluded)`,
    `Checkpoints:   ${st.checkpointsCount} | Retained G-codes: ${st.retainedGcodeCount} | Pruned: ${st.prunedGcodeCount}`,
    `Disk / RAM:    ${(st.artifactStoreBytes / (1024 * 1024)).toFixed(2)} MB local artifacts | ${st.processRssMb} MB RSS`,
    ``,
    `Models:`,
    ...st.models.map(
      (m) =>
        `  - [${m.status.padEnd(9)}] ${m.filename} (${m.datasetSplit}) round=${m.currentRound} done=${m.completedCount}/${m.totalBudget} pareto=${m.paretoCount}`,
    ),
  ];
  return lines.join('\n');
}

async function main(): Promise<void> {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (command === 'vpqe-benchmark') {
    const out = strFlag(flags, 'out');
    if (!out) throw new Error('vpqe-benchmark requires --out <empty-dir>');
    const { runVpqeBenchmark } = await import('./vpqe-benchmark');
    const report = await runVpqeBenchmark(out);
    writeLine(JSON.stringify({ status: report.status, report: path.resolve(out, 'vpqe-benchmark.json') }));
    if (report.status !== 'complete_for_scope') process.exitCode = 2;
    return;
  }
  if (command === 'vpqe-surface-benchmark') {
    const evidence = strFlag(flags, 'evidence'),
      out = strFlag(flags, 'out');
    if (!evidence || !out) throw new Error('vpqe-surface-benchmark requires --evidence and --out');
    const { runSurfaceEvidenceBenchmark } = await import('./vpqe-surface-benchmark');
    const report = await runSurfaceEvidenceBenchmark(evidence, out);
    writeLine(JSON.stringify({ status: report.status, report: path.resolve(out, 'surface-benchmark.json') }));
    if (report.status !== 'complete_for_scope') process.exitCode = 2;
    return;
  }
  if (command === 'vpqe-analyze' || command === 'vpqe-surface') {
    const stl = strFlag(flags, 'stl'),
      gcode = strFlag(flags, 'gcode'),
      out = strFlag(flags, 'out');
    const coordinates = strFlag(flags, 'translation').split(',');
    const translation = coordinates.map(Number);
    if (
      !stl ||
      !gcode ||
      !out ||
      coordinates.some((n) => !n.trim()) ||
      translation.length !== 3 ||
      translation.some((n) => !Number.isFinite(n))
    )
      throw new Error('vpqe-analyze requires --stl, --gcode, --out and explicit --translation x,y,z');
    const { VirtualPrintQualityService } = await import('../quality/virtual-print-quality.service');
    const common = {
      translationMm: translation as [number, number, number],
      toleranceMm: flags.tolerance === undefined ? 0.1 : Number(strFlag(flags, 'tolerance', 'NaN')),
    };
    const { FullSurfaceQualityService } = await import('../quality/full-surface-quality.service');
    const report =
      command === 'vpqe-surface'
        ? await new FullSurfaceQualityService().analyzeFiles(stl, gcode, {
            ...common,
            spacingMm: flags.resolution === undefined ? 0.5 : Number(strFlag(flags, 'resolution', 'NaN')),
            searchDistanceMm: flags.search === undefined ? 0.5 : Number(strFlag(flags, 'search', 'NaN')),
          })
        : await new VirtualPrintQualityService().analyzeFiles(stl, gcode, {
            ...common,
            resolutionMm: flags.resolution === undefined ? 0.2 : Number(strFlag(flags, 'resolution', 'NaN')),
          });
    fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    writeLine(JSON.stringify({ status: report.status, report: path.resolve(out) }));
    if (report.status !== 'complete_for_scope') process.exitCode = 2;
    return;
  }

  // ---- HOST COMMAND 0: export-context (reusable knowledge/calibration/hardware snapshot) ----
  if (command === 'export-context') {
    const configPath = strFlag(flags, 'config');
    const outPath = strFlag(flags, 'out');
    if (!configPath || !outPath) {
      throw new Error(
        'export-context requires --config <lab-config.json> and --out <host-context-snapshot.zip>',
      );
    }
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const useDb = !flags['no-db'] && Boolean(process.env.DATABASE_URL);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ExperimentPackageExporterService } = require('./experiment-package-exporter.service');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ExperimentRepositoryService } = require('../experiments/experiment-repository.service');

    let prisma: { $connect: () => Promise<void>; $disconnect: () => Promise<void> } | undefined;
    if (useDb) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { PrismaClient } = require('@prisma/client');
      prisma = new PrismaClient();
      await prisma!.$connect();
    }
    try {
      const repo = prisma ? new ExperimentRepositoryService(prisma) : undefined;
      const exporter = new ExperimentPackageExporterService(prisma, repo);
      const res = await exporter.exportHostContextSnapshot({
        outputZipPath: path.resolve(outPath),
        printerBrand: cfg.printerProfile?.brand ?? cfg.printerBrand ?? 'anycubic',
        printerModel: cfg.printerProfile?.model ?? cfg.printerModel ?? 'kobra-x',
        extruderType: cfg.printerProfile?.extruderType ?? cfg.extruderType ?? 'direct_drive',
        nozzleDiameterMm: cfg.nozzleDiameter ?? cfg.nozzleDiameterMm ?? 0.4,
        nozzleMaterial: cfg.printerProfile?.nozzleMaterial ?? 'brass',
        materialCode: cfg.filamentProfile?.materialCode ?? cfg.materialCode ?? 'PLA',
        materialVariant: cfg.filamentProfile?.materialVariant ?? cfg.materialVariant,
        filamentDensityGcm3: cfg.filamentProfile?.densityGcm3 ?? cfg.filamentDensityGcm3 ?? 1.24,
        filamentDiameterMm: cfg.filamentProfile?.diameterMm ?? cfg.filamentDiameterMm ?? 1.75,
        presetOverrides: cfg.presetOverrides,
        includeDevelopmentVirtualExperiences: true,
      });
      writeLine(JSON.stringify(res, null, 2));
    } finally {
      if (prisma) await prisma.$disconnect();
    }
    return;
  }

  // ---- HOST COMMAND 1: export-package ----
  if (command === 'export-package') {
    const configPath = strFlag(flags, 'config');
    const outPath = strFlag(flags, 'out');
    if (!configPath || !outPath) {
      throw new Error('export-package requires --config <lab-config.json> and --out <package.zip>');
    }
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const useDb = !flags['no-db'] && Boolean(process.env.DATABASE_URL);

    // Lazy load host exporter & optional PrismaService
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ExperimentPackageExporterService } = require('./experiment-package-exporter.service');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ExperimentRepositoryService } = require('../experiments/experiment-repository.service');

    let prisma: { $connect: () => Promise<void>; $disconnect: () => Promise<void> } | undefined;
    if (useDb) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { PrismaClient } = require('@prisma/client');
      prisma = new PrismaClient();
      await prisma!.$connect();
    }
    try {
      const repo = prisma ? new ExperimentRepositoryService(prisma) : undefined;
      const exporter = new ExperimentPackageExporterService(prisma, repo);
      const res = await exporter.exportPackage({
        ...cfg,
        outputZipPath: path.resolve(outPath),
      });
      writeLine(JSON.stringify(res, null, 2));
    } finally {
      if (prisma) await prisma.$disconnect();
    }
    return;
  }

  // ---- HOST COMMAND 2: import-results ----
  if (command === 'import-results') {
    const resultsZip = strFlag(flags, 'results');
    if (!resultsZip) {
      throw new Error('import-results requires --results <experiment-results.zip>');
    }
    const quarantineDir = strFlag(flags, 'quarantine-dir') || path.resolve('./quarantine');
    const artifactsDir = strFlag(flags, 'artifacts-dir');
    const useDb = !flags['no-db'] && Boolean(process.env.DATABASE_URL);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ResultPackageImporterService } = require('./result-package-importer.service');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ExperimentArtifactStorageService } = require('../experiments/artifact-storage.service');

    let prisma: { $connect: () => Promise<void>; $disconnect: () => Promise<void> } | undefined;
    if (useDb) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { PrismaClient } = require('@prisma/client');
      prisma = new PrismaClient();
      await prisma!.$connect();
    }
    try {
      const importer = new ResultPackageImporterService(prisma);
      const artifactStorage = artifactsDir
        ? new ExperimentArtifactStorageService({ rootDir: path.resolve(artifactsDir) })
        : null;
      const report = await importer.importResultPackage({
        resultZipPath: path.resolve(resultsZip),
        quarantineDir: path.resolve(quarantineDir),
        artifactStorage,
      });
      writeLine(JSON.stringify(report, null, 2));
      if (!report.ok) process.exitCode = 1;
    } finally {
      if (prisma) await prisma.$disconnect();
    }
    return;
  }

  // ---- STANDALONE OFFLINE RUNNER COMMANDS ----
  const workspaceDir = strFlag(flags, 'workspace', process.env.OFFLINE_LAB_WORKSPACE || './workspace');
  const workerUrl = strFlag(flags, 'worker-url') || process.env.SLICER_SERVICE_URL || undefined;
  const preferDirectCli = !flags['use-http-worker'];

  if (command === 'verify-workspace') {
    const rec = verifyAndRecoverLegacyWorkspace(workspaceDir, {
      createBackup: Boolean(flags.backup),
    });
    writeLine(JSON.stringify(rec, null, 2));
    if (rec.unrecoverableMissingCount > 0) process.exitCode = 2;
    return;
  }

  if (command === 'worker-daemon') {
    const configPath = strFlag(flags, 'config', '/data/lab-config.json');
    const resultsDir = strFlag(flags, 'results-dir', '/data/results');
    const daemon = new OfflineLabWorkerDaemon({ workspaceDir, configPath, resultsDir });
    await daemon.runLoop();
    return;
  }

  if (command === 'dashboard') {
    const port = numFlag(flags, 'port', 4177) ?? 4177;
    const host = strFlag(flags, 'host', '0.0.0.0');
    const modelsDir = strFlag(flags, 'models-dir', '/data/models');
    const resultsDir = strFlag(flags, 'results-dir', '/data/results');
    const configPath = strFlag(flags, 'config', '/data/lab-config.json');
    const releaseManifestPath = strFlag(flags, 'release-manifest', '/data/release-manifest.json');
    await startOfflineLabDashboardServer({
      workspaceDir,
      modelsDir,
      resultsDir,
      configPath,
      releaseManifestPath,
      host,
      port,
    });
    return;
  }

  if (command === 'benchmark') {
    const configPath = strFlag(flags, 'config');
    const rawCfg =
      configPath && fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
    const modelsDirectory = strFlag(flags, 'models-dir') || rawCfg.modelsDirectory || '/data/models';
    const tuner = new AutoPerformanceTunerService();
    const report = await tuner.runAutoBenchmark({
      workspaceDir,
      modelsDirectory,
      minSlicesPerLevel: numFlag(flags, 'min-slices', 4),
      onProgress: (msg) => {
        if (!flags.json) writeLine(msg);
      },
    });
    if (flags.apply && configPath && fs.existsSync(configPath)) {
      rawCfg.concurrency = report.recommendedProfile.concurrency;
      rawCfg.threadsPerJob = report.recommendedProfile.threadsPerJob;
      rawCfg.maxMemoryMb = report.recommendedProfile.maxMemoryMb;
      rawCfg.multiContextMatrix = rawCfg.multiContextMatrix ?? { enabled: true };
      rawCfg.multiContextMatrix.concurrency = report.recommendedProfile.concurrency;
      rawCfg.multiContextMatrix.threadsPerJob = report.recommendedProfile.threadsPerJob;
      fs.writeFileSync(configPath, JSON.stringify(rawCfg, null, 2), 'utf8');
    }
    writeLine(
      flags.json
        ? JSON.stringify(report, null, 2)
        : `Auto Benchmark Complete: recommended concurrency=${report.recommendedProfile.concurrency}, threadsPerJob=${report.recommendedProfile.threadsPerJob} (${report.recommendedProfile.estimatedSlicesPerMinute} slices/min) — saved ${path.join(workspaceDir, 'perf-benchmark-report.json')}`,
    );
    return;
  }

  // Phase 11.2 Priority 3 & 4: Handle Multi-Context Matrix commands BEFORE creating a root
  // single-context `lab-state.sqlite` so multi-context workspaces remain cleanly isolated under `contexts/`.
  if (command === 'scan') {
    const configPath = strFlag(flags, 'config');
    if (!configPath) throw new Error('scan requires --config <lab-config.json>');
    const rawCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (rawCfg.multiContextMatrix?.enabled || flags.matrix) {
      const matrixSvc = new MultiContextMatrixService();
      const built = matrixSvc.buildMatrix(
        {
          modelsDirectory: rawCfg.modelsDirectory,
          hostContextPath: rawCfg.hostContextPath,
          globalSplitManifestPath:
            strFlag(flags, 'split-manifest') || rawCfg.multiContextMatrix?.globalSplitManifestPath,
          printerIds: rawCfg.multiContextMatrix?.printerIds,
          nozzlesMm: rawCfg.multiContextMatrix?.nozzlesMm,
          materials: rawCfg.multiContextMatrix?.materials ?? ['PLA', 'PETG'],
          candidateBudgetPerContext:
            rawCfg.multiContextMatrix?.candidateBudgetPerContext ?? rawCfg.candidateBudgetPerModel ?? 6,
          baselineOnly: Boolean(rawCfg.multiContextMatrix?.baselineOnly || flags['baseline-only']),
          defaultPurpose: rawCfg.defaultPurpose ?? 'unknown',
          datasetSplitPolicy: rawCfg.datasetSplitPolicy,
          continueOnModelFailure: rawCfg.continueOnModelFailure !== false,
        },
        { workspaceDir },
      );
      const mx = built.matrix;
      if (flags.json) {
        writeLine(
          JSON.stringify(
            {
              catalogSummaryPath: built.catalogSummaryPath,
              matrixJsonPath: built.matrixJsonPath,
              matrix: mx,
            },
            null,
            2,
          ),
        );
      } else {
        writeLine('=== Multi-Context Experiment Matrix (DRY-RUN — zero slicing executed) ===');
        writeLine(
          `Registry Digest:    ${mx.registryDigest.slice(0, 16)}... | Default Purpose: ${mx.defaultPurpose}`,
        );
        writeLine(`Models Valid:       ${mx.totals.modelsDiscoveredValid} unique STL(s)`);
        writeLine(
          `Registry Contexts:  ${mx.totals.registryContextsEligible} eligible / ${mx.totals.registryContextsBlocked} blocked (of ${mx.totals.registryContextsConsidered} considered)`,
        );
        writeLine(
          `Experiment Matrix:  ${mx.totals.eligibleCells} eligible cells, ${mx.totals.excludedCells} excluded cells, max ${mx.totals.plannedMaxSlices} slices`,
        );
        writeLine(
          `Cross-Context Split: dev=${mx.crossContextSplitIntegrity.countsBySplitUniqueModels.development}, val=${mx.crossContextSplitIntegrity.countsBySplitUniqueModels.validation}, held_out=${mx.crossContextSplitIntegrity.countsBySplitUniqueModels.held_out} (consistent=${mx.crossContextSplitIntegrity.crossContextSplitConsistencyPassed})`,
        );
        for (const [pid, ps] of Object.entries(mx.byPrinterSummary)) {
          writeLine(
            `  - ${pid} (${ps.exactModel}, ${ps.sourceTier}): eligibleCtx=${ps.eligibleContexts}, blockedCtx=${ps.blockedContexts}, nozzles=[${ps.nozzlesEligibleMm.join(',')}], eligibleCells=${ps.eligibleCells}`,
          );
        }
        if (mx.blockedRegistryContexts.length > 0) {
          writeLine('Blocked Contexts (fail-closed, zero silent fallback):');
          for (const b of mx.blockedRegistryContexts) {
            writeLine(`  * ${b.contextId}: ${b.blockReasons.join(' | ')}`);
          }
        }
        writeLine(`Saved Catalog JSON: ${built.catalogSummaryPath}`);
        writeLine(`Saved Matrix JSON:  ${built.matrixJsonPath}`);
      }
      return;
    }
  }

  if (command === 'run') {
    const configPath = strFlag(flags, 'config');
    if (!configPath) throw new Error('run requires --config <lab-config.json>');
    const rawCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (rawCfg.multiContextMatrix?.enabled || flags.matrix) {
      const matrixSvc = new MultiContextMatrixService();
      const res = await matrixSvc.runMatrix(
        {
          modelsDirectory: rawCfg.modelsDirectory,
          hostContextPath: rawCfg.hostContextPath,
          globalSplitManifestPath:
            strFlag(flags, 'split-manifest') || rawCfg.multiContextMatrix?.globalSplitManifestPath,
          printerIds: rawCfg.multiContextMatrix?.printerIds,
          nozzlesMm: rawCfg.multiContextMatrix?.nozzlesMm,
          materials: rawCfg.multiContextMatrix?.materials ?? ['PLA', 'PETG'],
          candidateBudgetPerContext:
            rawCfg.multiContextMatrix?.candidateBudgetPerContext ?? rawCfg.candidateBudgetPerModel ?? 6,
          concurrency:
            numFlag(flags, 'concurrency') ??
            rawCfg.multiContextMatrix?.concurrency ??
            rawCfg.concurrency ??
            2,
          threadsPerJob:
            numFlag(flags, 'threads-per-job') ??
            rawCfg.multiContextMatrix?.threadsPerJob ??
            rawCfg.threadsPerJob,
          maxMemoryMb: numFlag(flags, 'max-memory-mb') ?? rawCfg.maxMemoryMb,
          retentionPolicy: rawCfg.retentionPolicy,
          defaultPurpose: rawCfg.defaultPurpose ?? 'unknown',
          datasetSplitPolicy: rawCfg.datasetSplitPolicy,
          continueOnModelFailure: rawCfg.continueOnModelFailure !== false,
          baselineOnly: Boolean(rawCfg.multiContextMatrix?.baselineOnly || flags['baseline-only']),
          massBatchGuardrails: {
            ...(rawCfg.multiContextMatrix?.massBatchGuardrails ?? {}),
            ...(numFlag(flags, 'max-attempts')
              ? { globalMaxSlicingAttempts: numFlag(flags, 'max-attempts') }
              : {}),
            ...(numFlag(flags, 'disk-quota-mb') ? { diskQuotaMb: numFlag(flags, 'disk-quota-mb') } : {}),
          },
          searchStrategy: rawCfg.searchStrategy,
        },
        {
          workspaceDir,
          slicerWorkerUrl: workerUrl,
          preferDirectCli,
          onContextProgress: (msg) => writeLine(msg),
        },
      );
      writeLine(
        flags.json
          ? JSON.stringify(res, null, 2)
          : `Multi-Context Run Complete: ${res.contextsSucceeded}/${res.contextsExecuted} contexts succeeded, ${res.totalExperimentsCommitted} experiments (${res.totalEffectiveExperiments} effective)`,
      );
      return;
    }
  }

  const isMultiContextWorkspace =
    fs.existsSync(path.join(workspaceDir, 'multi-context-run-summary.json')) ||
    (fs.existsSync(path.join(workspaceDir, 'contexts')) &&
      !fs.existsSync(path.join(workspaceDir, 'lab-state.sqlite')));

  if (command === 'status' && isMultiContextWorkspace) {
    const summaryPath = path.join(workspaceDir, 'multi-context-run-summary.json');
    if (fs.existsSync(summaryPath)) {
      const raw = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
      if (flags.json) {
        writeLine(JSON.stringify(raw, null, 2));
      } else {
        writeLine('=== Portable Offline Multi-Context Lab Status ===');
        writeLine(`Workspace:   ${workspaceDir}`);
        writeLine(`Registry:    ${String(raw.registryDigest ?? '').slice(0, 16)}...`);
        writeLine(
          `Contexts:    ${raw.contextsSucceeded}/${raw.contextsExecuted} succeeded | Experiments: ${raw.totalExperimentsCommitted} (${raw.totalEffectiveExperiments} effective)`,
        );
        for (const cs of raw.contextSummaries ?? []) {
          writeLine(
            `  - ${cs.contextId}: done=${cs.modelsCompleted}, exps=${cs.experimentsCommitted}, eff=${cs.effectiveCount}${cs.error ? ` ERROR=${cs.error}` : ''}`,
          );
        }
      }
      return;
    }
  }

  if (command === 'export-results' && isMultiContextWorkspace) {
    const outPath = strFlag(flags, 'out');
    if (!outPath) throw new Error('export-results requires --out <experiment-results.zip>');
    const matrixSvc = new MultiContextMatrixService();
    const modeOverride = strFlag(flags, 'mode') as ArtifactRetentionMode | '';
    const res = matrixSvc.exportUnifiedResults(workspaceDir, path.resolve(outPath), {
      allowPartial: Boolean(flags.partial),
      retentionModeOverride:
        modeOverride === 'MINIMAL' || modeOverride === 'SELECTIVE' || modeOverride === 'FULL'
          ? modeOverride
          : undefined,
    });
    writeLine(JSON.stringify(res, null, 2));
    return;
  }

  const runner = new OfflineLabRunner({
    workspaceDir,
    slicerWorkerUrl: workerUrl,
    preferDirectCli,
  });

  try {
    if (command === 'scan') {
      const configPath = strFlag(flags, 'config');
      if (!configPath) throw new Error('scan requires --config <lab-config.json>');
      const rawCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const scanRes = runner.scanAndPlanFromDirectory(rawCfg);
      const cs = scanRes.discovery.catalogSummary;
      if (flags.json) {
        writeLine(
          JSON.stringify(
            {
              catalogSummaryPath: scanRes.catalogSummaryPath,
              experimentPlanPath: scanRes.experimentPlanPath,
              catalogSummary: cs,
              experimentPlans: scanRes.experimentPlans,
            },
            null,
            2,
          ),
        );
      } else {
        writeLine(`=== Model Catalog Summary (DRY-RUN — zero slicing executed) ===`);
        writeLine(`Models Directory:   ${cs.modelsDirectory}`);
        writeLine(
          `Unit Assumption:    ${cs.unitAssumption} | Build Volume: ${cs.printerBuildVolumeMm.x}x${cs.printerBuildVolumeMm.y}x${cs.printerBuildVolumeMm.z}mm`,
        );
        writeLine(
          `Files Scanned:      ${cs.totals.totalStlFilesFound} STL(s) -> ${cs.totals.validUniqueModels} valid unique, ${cs.totals.exactDuplicatesSkipped} exact duplicates, ${cs.totals.invalidModelsFailed} failed`,
        );
        writeLine(
          `Variants / Compat:  ${cs.totals.scaleVariantsDetected} scale variants, ${cs.totals.nearDuplicatesDetected} near-duplicates | ${cs.totals.printerCompatibleModels} fit printer, ${cs.totals.printerIncompatibleModels} incompatible, ${cs.totals.modelsNeedingReview} need review`,
        );
        writeLine(
          `Grouped Splits:     dev=${cs.splitManifest.countsBySplit.development}, val=${cs.splitManifest.countsBySplit.validation}, held_out=${cs.splitManifest.countsBySplit.held_out} (seed=${cs.splitManifest.policy.seed}, leakagePassed=${cs.splitManifest.leakageCheckPassed})`,
        );
        writeLine(
          `Missing Coverage:   ${cs.missingGeometryCoverage.map((x) => x.tag).join(', ') || '(all 12 tags covered)'}`,
        );
        writeLine(`Saved Catalog JSON: ${scanRes.catalogSummaryPath}`);
        writeLine(`Saved Plan JSON:    ${scanRes.experimentPlanPath}`);
      }
      return;
    }

    if (command === 'run') {
      const configPath = strFlag(flags, 'config');
      if (!configPath) throw new Error('run requires --config <lab-config.json>');
      const rawCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const res = await runner.runFromDirectoryConfig(rawCfg, {
        maxParallelModels: numFlag(flags, 'concurrency'),
        maxMemoryMb: numFlag(flags, 'max-memory-mb'),
        stopAfterNewCandidates: numFlag(flags, 'stop-after'),
        onProgress: (evt) => {
          writeLine(
            `[${evt.timestamp}] ${evt.filename} r${evt.roundIndex} ${evt.candidateId} (${evt.strategy}) -> ${evt.lifecycleStatus} | orca=${evt.orcaEstimatedSec ?? '-'}s | mass=${evt.totalMaterialGrams ?? '-'}g | ${evt.durationMs}ms`,
          );
        },
      });
      writeLine(flags.json ? JSON.stringify(res, null, 2) : formatStatusText(res.status));
      return;
    }

    if (command === 'import-package') {
      const pkgPath = strFlag(flags, 'package');
      if (!pkgPath) throw new Error('import-package requires --package <experiment-package.zip>');
      const mode = strFlag(flags, 'retention') as ArtifactRetentionMode | '';
      const res = runner.importPackage(path.resolve(pkgPath), {
        retentionMode: mode || undefined,
        maxCandidatesPerModel: numFlag(flags, 'max-candidates'),
        maxRetainedGcodesPerModel: numFlag(flags, 'max-gcodes'),
      });
      writeLine(JSON.stringify(res, null, 2));
      return;
    }

    if (command === 'start' || command === 'resume') {
      const report = await (command === 'start' ? runner.start : runner.resume).call(runner, {
        maxParallelModels: numFlag(flags, 'concurrency'),
        maxMemoryMb: numFlag(flags, 'max-memory-mb'),
        stopAfterNewCandidates: numFlag(flags, 'stop-after'),
        onProgress: (evt) => {
          writeLine(
            `[${evt.timestamp}] ${evt.filename} r${evt.roundIndex} ${evt.candidateId} (${evt.strategy}) -> ${evt.lifecycleStatus} | orca=${evt.orcaEstimatedSec ?? '-'}s | mass=${evt.totalMaterialGrams ?? '-'}g | ${evt.durationMs}ms`,
          );
        },
      });
      writeLine(flags.json ? JSON.stringify(report, null, 2) : formatStatusText(report));
      return;
    }

    if (command === 'pause') {
      runner.requestPause();
      writeLine(`Pause signal recorded for workspace: ${runner.workspaceDir}`);
      return;
    }

    if (command === 'cancel') {
      runner.requestCancel();
      writeLine(`Cancel signal recorded for workspace: ${runner.workspaceDir}`);
      return;
    }

    if (command === 'status') {
      const st = runner.getStatus();
      writeLine(flags.json ? JSON.stringify(st, null, 2) : formatStatusText(st));
      return;
    }

    if (command === 'retention') {
      const mode = strFlag(flags, 'mode') as ArtifactRetentionMode;
      if (!['MINIMAL', 'SELECTIVE', 'FULL'].includes(mode)) {
        throw new Error('retention requires --mode MINIMAL|SELECTIVE|FULL');
      }
      const res = runner.applyRetentionPolicy(mode, numFlag(flags, 'max-gcodes'));
      writeLine(JSON.stringify(res, null, 2));
      return;
    }

    if (command === 'export-results') {
      const outPath = strFlag(flags, 'out');
      if (!outPath) throw new Error('export-results requires --out <experiment-results.zip>');
      const res = runner.exportResults(path.resolve(outPath), {
        allowPartial: Boolean(flags.partial),
      });
      writeLine(JSON.stringify(res, null, 2));
      return;
    }

    if (command === 'replay') {
      const expId = strFlag(flags, 'experiment');
      if (!expId) throw new Error('replay requires --experiment <experimentId>');
      const res = await runner.replayCandidate(expId);
      writeLine(JSON.stringify(res, null, 2));
      if (!res.metricsMatch) process.exitCode = 1;
      return;
    }

    if (command === 'serve-status') {
      const port = numFlag(flags, 'port', 6099) ?? 6099;
      const srv = http.createServer((req, res) => {
        const st = runner.getStatus();
        if (req.url === '/status.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(st, null, 2));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Offline Slicing Lab</title><style>body{font-family:monospace;background:#0f172a;color:#e2e8f0;padding:24px}pre{background:#1e293b;padding:16px;border-radius:8px}</style></head><body><h2>Portable Offline Virtual Slicing Lab (Local Status)</h2><pre>${formatStatusText(st)}</pre></body></html>`,
        );
      });
      await new Promise<void>((resolve) => {
        srv.listen(port, '127.0.0.1', () => {
          writeLine(`Offline Lab local status dashboard listening on http://127.0.0.1:${port}`);
        });
        process.on('SIGINT', () => {
          srv.close(() => resolve());
        });
      });
      return;
    }

    throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  } finally {
    runner.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[offline-lab-cli] ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
