function normalizePath(value) {
  return String(value).replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/$/u, '');
}

export function missingDockerContextInputs(entries, dockerfileText) {
  const normalizedEntries = entries.map(normalizePath);
  const missing = [];
  for (const [index, text] of dockerfileText.split(/\r?\n/u).entries()) {
    const instruction = /^\s*(?:COPY|ADD)\s+(.+)$/iu.exec(text);
    if (!instruction) continue;
    const [first, ...rest] = instruction[1].trim().split(/\s+/u);
    if (first.startsWith('--from=')) continue;
    const sources = [first, ...rest.slice(0, -1)];
    const line = index + 1;
    // The release Dockerfile uses literal, space-separated context paths.
    if (!rest.length || sources.some((source) => !/^(?:\.\/)?[\w./-]+$/u.test(source) || source === '.')) {
      throw new Error(`Unsupported Docker build input at Dockerfile:${line}`);
    }
    for (const source of sources.map(normalizePath)) {
      if (!normalizedEntries.some((entry) => entry === source || entry.startsWith(`${source}/`))) {
        missing.push({ source, line });
      }
    }
  }
  return missing;
}

export function assertDockerContextComplete(entries, dockerfileText) {
  const missing = missingDockerContextInputs(entries, dockerfileText);
  if (missing.length) {
    const details = missing.map(({ source, line }) => `Dockerfile:${line} ${source}`).join(', ');
    throw new Error(`Release archive is missing Docker build inputs: ${details}`);
  }
}
