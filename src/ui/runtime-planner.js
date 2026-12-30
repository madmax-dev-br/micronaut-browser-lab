// Pure, browser-safe JAR-aware execution planner, error recovery detector, and offline relay guidance builder.
// Zero DOM or Node-only APIs so it works identically in browser UI and Node tests.

import {
  DEFAULT_JAVA_MAJOR,
  findCompatibleInstalledJdk,
  normalizeLocalJavaStatus,
  parseJavaMajor,
} from '../relay-client.js';

export const BROWSER_VM_MAX_JAVA_MAJOR = 21;

function recommendMajorFromRequired(requiredMajor) {
  const req = parseJavaMajor(requiredMajor);
  if (!req || req <= 21) return DEFAULT_JAVA_MAJOR;
  if (req <= 25) return 25;
  return req;
}

export function normalizeJarAnalysis(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const maxClassMajor = Number.isFinite(Number(raw.maxClassMajor)) ? Math.trunc(Number(raw.maxClassMajor)) : null;
  const minClassMajor = Number.isFinite(Number(raw.minClassMajor)) ? Math.trunc(Number(raw.minClassMajor)) : null;
  const requiredJavaMajor = parseJavaMajor(raw.requiredJavaMajor ?? raw.javaRelease)
    || (maxClassMajor && maxClassMajor >= 45 ? maxClassMajor - 44 : 0)
    || null;
  const recommendedJavaMajor = parseJavaMajor(raw.recommendedJavaMajor)
    || recommendMajorFromRequired(requiredJavaMajor);

  const mainClass = raw.mainClass || null;
  const hasMainClass = raw.hasMainClass !== undefined ? Boolean(raw.hasMainClass) : Boolean(mainClass);
  const isFatJar = Boolean(raw.isFatJar);
  const hasMicronautRuntime = Boolean(raw.hasMicronautRuntime);
  const hasNetty = Boolean(raw.hasNetty);
  const serviceFiles = Array.isArray(raw.serviceFiles) ? raw.serviceFiles.map(String) : [];
  const serviceFilesCount = Number.isFinite(Number(raw.serviceFilesCount))
    ? Math.trunc(Number(raw.serviceFilesCount))
    : serviceFiles.length;
  const serviceProvidersCount = Number.isFinite(Number(raw.serviceProvidersCount))
    ? Math.trunc(Number(raw.serviceProvidersCount))
    : 0;
  const appUsesServiceLoader = Boolean(raw.appUsesServiceLoader || raw.usesServiceLoaderBytecode);
  const hasServiceLoader = Boolean(
    raw.hasServiceLoader || appUsesServiceLoader || serviceFilesCount > 0 || serviceProvidersCount > 0,
  );
  const detectedApis = Array.isArray(raw.detectedApis) ? raw.detectedApis.map(String) : [];
  const multiReleaseVersions = Array.isArray(raw.multiReleaseVersions)
    ? raw.multiReleaseVersions.map((n) => parseJavaMajor(n)).filter((n) => n > 0)
    : [];

  const reasonsRaw = Array.isArray(raw.localJavaReasons)
    ? raw.localJavaReasons
    : (Array.isArray(raw.reasons) ? raw.reasons : []);
  const reasons = reasonsRaw.map(String).filter(Boolean);

  const canRunOnLocalJava = Boolean(isFatJar && hasMainClass);
  const recommendedEngine = raw.recommendedEngine === 'local-java' || raw.recommendedEngine === 'browser-js'
    ? raw.recommendedEngine
    : (canRunOnLocalJava && (hasServiceLoader || hasNetty || (requiredJavaMajor && requiredJavaMajor > BROWSER_VM_MAX_JAVA_MAJOR) || detectedApis.length > 0)
      ? 'local-java'
      : 'browser-js');

  return {
    ...raw,
    fileName: raw.fileName || 'app.jar',
    sizeBytes: Number(raw.sizeBytes) || 0,
    totalClasses: Number(raw.totalClasses) || 0,
    appClassesCount: Number(raw.appClassesCount) || 0,
    mainClass,
    hasMainClass,
    isFatJar,
    canRunOnLocalJava,
    hasMicronautRuntime,
    hasNetty,
    minClassMajor,
    maxClassMajor,
    javaRelease: requiredJavaMajor,
    requiredJavaMajor,
    recommendedJavaMajor,
    hasServiceLoader,
    appUsesServiceLoader,
    usesServiceLoaderBytecode: appUsesServiceLoader,
    serviceFiles,
    serviceFilesCount,
    serviceProvidersCount,
    detectedApis,
    multiReleaseVersions,
    localJavaReasons: reasons,
    reasons,
    recommendedEngine,
    summary: raw.summary || '',
  };
}

export function mergeJarAnalyses(browserAnalysis, relayAnalysis) {
  const b = normalizeJarAnalysis(browserAnalysis);
  const r = normalizeJarAnalysis(relayAnalysis);
  if (!b && !r) return null;
  if (!b) return r;
  if (!r) return b;

  const combinedReasons = [...new Set([...(b.localJavaReasons || []), ...(r.reasons || [])])];
  const combinedApis = [...new Set([...(b.detectedApis || []), ...(r.detectedApis || [])])];
  const combinedServices = b.serviceFiles.length >= r.serviceFiles.length ? b.serviceFiles : r.serviceFiles;

  return normalizeJarAnalysis({
    ...b,
    ...r,
    mainClass: r.mainClass || b.mainClass,
    hasMainClass: b.hasMainClass || r.hasMainClass,
    isFatJar: b.isFatJar || r.isFatJar,
    hasMicronautRuntime: b.hasMicronautRuntime || r.hasMicronautRuntime,
    hasNetty: b.hasNetty || r.hasNetty,
    requiredJavaMajor: Math.max(b.requiredJavaMajor || 0, r.requiredJavaMajor || 0) || null,
    recommendedJavaMajor: Math.max(b.recommendedJavaMajor || 0, r.recommendedJavaMajor || 0) || DEFAULT_JAVA_MAJOR,
    hasServiceLoader: b.hasServiceLoader || r.hasServiceLoader,
    appUsesServiceLoader: b.appUsesServiceLoader || r.appUsesServiceLoader,
    serviceFiles: combinedServices,
    serviceFilesCount: Math.max(b.serviceFilesCount, r.serviceFilesCount, combinedServices.length),
    serviceProvidersCount: Math.max(b.serviceProvidersCount, r.serviceProvidersCount),
    detectedApis: combinedApis,
    multiReleaseVersions: b.multiReleaseVersions.length ? b.multiReleaseVersions : r.multiReleaseVersions,
    localJavaReasons: combinedReasons,
    reasons: combinedReasons,
    recommendedEngine: (b.recommendedEngine === 'local-java' || r.recommendedEngine === 'local-java') && (b.canRunOnLocalJava || r.canRunOnLocalJava)
      ? 'local-java'
      : (r.recommendedEngine || b.recommendedEngine),
    summary: r.summary || b.summary,
  });
}

export function describeJarRequirements(rawAnalysis) {
  const a = normalizeJarAnalysis(rawAnalysis);
  if (!a) return '';
  const parts = [];
  if (a.requiredJavaMajor) parts.push(`Java ${a.requiredJavaMajor}`);
  parts.push(a.canRunOnLocalJava ? 'fat JAR' : (a.isFatJar ? 'fat JAR (no Main-Class)' : 'thin JAR'));
  if (a.hasServiceLoader) {
    const svc = a.serviceFilesCount > 0 ? ` (${a.serviceFilesCount} META-INF/services)` : '';
    parts.push(`ServiceLoader${svc}`);
  }
  if (a.hasNetty) parts.push('Netty');
  return parts.join(' · ');
}

export function buildDownloadReason(rawAnalysis, targetMajor, extraContext = null) {
  const a = normalizeJarAnalysis(rawAnalysis);
  const major = parseJavaMajor(targetMajor) || a?.recommendedJavaMajor || DEFAULT_JAVA_MAJOR;
  const clauses = [];

  if (extraContext) {
    clauses.push(extraContext);
  } else if (a) {
    if (a.requiredJavaMajor) {
      clauses.push(`JAR requires Java ${a.requiredJavaMajor}`);
    } else {
      clauses.push(`JAR targets Java ${major}`);
    }
    if (a.hasServiceLoader) {
      clauses.push('uses ServiceLoader');
    } else if (a.hasNetty) {
      clauses.push('uses Netty');
    } else if (a.localJavaReasons?.length) {
      clauses.push(a.localJavaReasons[0]);
    }
  } else {
    clauses.push(`Local Java engine requires Java ${major}`);
  }

  return `${clauses.join(' / ')} — downloading Local OpenJDK ${major} runner…`;
}

export function isRecoverableBrowserVmError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const msg = String(err.message || err);
  if (name === 'UnsatisfiedApiError' || name === 'UnsupportedClassVersionError') return true;
  if (/UnsatisfiedApiError|Unimplemented (class|method|native|JDK|API)/i.test(msg)) return true;
  if (/ServiceLoader|SoftServiceLoader/i.test(msg)) return true;
  if (/Unsupported (class file|bytecode) (major )?version/i.test(msg)) return true;
  if (/Unimplemented.*(?:java|javax|jdk|sun|io\.netty)[/.]/i.test(msg)) return true;
  if (/(?:java|javax)\/[A-Za-z0-9_/$]+.*(?:not implemented|unimplemented|missing)/i.test(msg)) return true;
  return false;
}

export function planJarExecution({
  enginePreference = 'auto',
  jarAnalysis = null,
  relayConnected = false,
  localJava = null,
} = {}) {
  const pref = ['auto', 'local-java', 'browser-js'].includes(enginePreference) ? enginePreference : 'auto';
  const analysis = normalizeJarAnalysis(jarAnalysis);
  const normLj = normalizeLocalJavaStatus(localJava);
  const defaultMajor = normLj?.defaultMajor || DEFAULT_JAVA_MAJOR;
  const minMajor = analysis?.requiredJavaMajor || 0;
  const recommendedMajor = analysis?.recommendedJavaMajor || defaultMajor;
  const compatibleJdk = relayConnected
    ? findCompatibleInstalledJdk(normLj, { minMajor, preferredMajor: recommendedMajor })
    : null;

  if (pref === 'browser-js') {
    return {
      engine: 'browser-js',
      targetJavaMajor: recommendedMajor,
      compatibleJdk,
      needsDownload: false,
      exceedsBrowserVmJava: Boolean(analysis?.requiredJavaMajor && analysis.requiredJavaMajor > BROWSER_VM_MAX_JAVA_MAJOR),
      canFallbackToLocalJava: false,
      reason: 'Execution engine set to Browser JS VM.',
      downloadReason: null,
    };
  }

  if (pref === 'local-java') {
    const targetJavaMajor = compatibleJdk ? compatibleJdk.major : recommendedMajor;
    const needsDownload = !compatibleJdk;
    const thinWarning = analysis && !analysis.canRunOnLocalJava
      ? ' (warning: JAR appears to be a thin JAR without Main-Class/embedded runtime)'
      : '';
    return {
      engine: 'local-java',
      targetJavaMajor,
      compatibleJdk,
      needsDownload,
      exceedsBrowserVmJava: false,
      canFallbackToLocalJava: false,
      reason: compatibleJdk
        ? `Execution engine set to Local Java — using installed OpenJDK ${compatibleJdk.version || compatibleJdk.major}${thinWarning}.`
        : `Execution engine set to Local Java — OpenJDK ${targetJavaMajor} will be downloaded locally${thinWarning}.`,
      downloadReason: needsDownload ? buildDownloadReason(analysis, targetJavaMajor) : null,
    };
  }

  // ---- Auto mode (smart JAR-dependent selection) ----

  // 1. Thin JAR (no embedded runtime or no Main-Class) -> always run on Browser JS VM in auto mode
  if (analysis && !analysis.canRunOnLocalJava) {
    const why = !analysis.hasMainClass
      ? 'no Main-Class in manifest'
      : 'thin JAR without embedded Micronaut runtime';
    return {
      engine: 'browser-js',
      targetJavaMajor: recommendedMajor,
      compatibleJdk,
      needsDownload: false,
      exceedsBrowserVmJava: Boolean(analysis.requiredJavaMajor && analysis.requiredJavaMajor > BROWSER_VM_MAX_JAVA_MAJOR),
      canFallbackToLocalJava: false,
      reason: `Auto mode: ${why} — selecting Browser JS VM (Local Java requires a runnable fat/shadow JAR).`,
      downloadReason: null,
    };
  }

  // 2. JAR explicitly recommends Local Java (e.g. fat runnable JAR with ServiceLoader, Netty, Java > 21, etc.)
  if (analysis && analysis.recommendedEngine === 'local-java') {
    const desc = describeJarRequirements(analysis);
    if (relayConnected) {
      const targetJavaMajor = compatibleJdk ? compatibleJdk.major : recommendedMajor;
      const needsDownload = !compatibleJdk;
      return {
        engine: 'local-java',
        targetJavaMajor,
        compatibleJdk,
        needsDownload,
        exceedsBrowserVmJava: false,
        canFallbackToLocalJava: false,
        reason: compatibleJdk
          ? `Auto mode: JAR (${desc}) recommends Local Java — using installed OpenJDK ${compatibleJdk.version || compatibleJdk.major} (${compatibleJdk.source || 'local-jdk'}).`
          : `Auto mode: JAR (${desc}) recommends Local Java and no compatible OpenJDK >= ${minMajor || targetJavaMajor} is installed — auto-downloading OpenJDK ${targetJavaMajor}.`,
        downloadReason: needsDownload ? buildDownloadReason(analysis, targetJavaMajor) : null,
      };
    }

    // Relay is offline while JAR recommends Local Java
    const exceedsBrowserVmJava = Boolean(
      analysis.requiredJavaMajor && analysis.requiredJavaMajor > BROWSER_VM_MAX_JAVA_MAJOR,
    );
    return {
      engine: 'browser-js',
      targetJavaMajor: recommendedMajor,
      compatibleJdk: null,
      needsDownload: false,
      exceedsBrowserVmJava,
      canFallbackToLocalJava: false,
      reason: exceedsBrowserVmJava
        ? `Auto mode: JAR requires Java ${analysis.requiredJavaMajor} bytecode (> Java ${BROWSER_VM_MAX_JAVA_MAJOR}) and local relay is offline.`
        : `Auto mode: JAR (${desc}) recommends Local Java, but local relay is offline — attempting Browser JS VM.`,
      downloadReason: null,
    };
  }

  // 3. Runnable fat JAR without mandatory Local Java markers (or no analysis available)
  if (relayConnected && compatibleJdk) {
    return {
      engine: 'local-java',
      targetJavaMajor: compatibleJdk.major,
      compatibleJdk,
      needsDownload: false,
      exceedsBrowserVmJava: false,
      canFallbackToLocalJava: false,
      reason: `Auto mode: Local relay connected with compatible OpenJDK ${compatibleJdk.version || compatibleJdk.major} — selecting Local Java.`,
      downloadReason: null,
    };
  }

  return {
    engine: 'browser-js',
    targetJavaMajor: recommendedMajor,
    compatibleJdk: null,
    needsDownload: false,
    exceedsBrowserVmJava: Boolean(analysis?.requiredJavaMajor && analysis.requiredJavaMajor > BROWSER_VM_MAX_JAVA_MAJOR),
    canFallbackToLocalJava: Boolean(relayConnected && (!analysis || analysis.canRunOnLocalJava)),
    reason: relayConnected
      ? 'Auto mode: starting in Browser JS VM (will auto-download Local Java if an unimplemented JDK API is hit).'
      : 'Auto mode: local relay offline — starting in Browser JS VM.',
    downloadReason: null,
  };
}

export function buildOfflineLocalJavaGuidance({
  error = null,
  jarAnalysis = null,
  relayOrigin = 'http://127.0.0.1:8788',
} = {}) {
  const a = normalizeJarAnalysis(jarAnalysis);
  const recMajor = a?.recommendedJavaMajor || DEFAULT_JAVA_MAJOR;
  const reqSummary = a ? describeJarRequirements(a) : `Java ${recMajor}`;
  const lines = [];

  if (error) {
    lines.push(error.message || String(error));
    lines.push('');
  }

  lines.push(`This JAR needs Local Java (OpenJDK ${recMajor}): ${reqSummary}.`);
  if (a?.localJavaReasons?.length) {
    lines.push(`Detected requirements: ${a.localJavaReasons.join('; ')}.`);
  }
  lines.push(
    `The local relay at ${relayOrigin} is currently offline. Start it with "make start" or "npm run relay" in this repository, `
    + `then click Restart (or reload the JAR) — Micronaut Browser Lab will automatically download OpenJDK ${recMajor} into .local-jdk/ and run the JAR locally.`,
  );

  return lines.join('\n');
}
