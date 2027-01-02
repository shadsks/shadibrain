import { readFileSync } from 'node:fs';

const schema = /^(run|command_execution|dynamic_tool|file_search|file_change|subagent) (completed|failed|cancelled|interrupted|rolled_back|idle|unknown) (codex|claude|gemini|unknown) (first|repeat|retry|unknown|na) ([1-9][0-9]{0,8})$/;

function summarize(input, includeProviderOutcomes) {
  const providerOutcomes = {};
  const demand = {}, outcomes = {}, providers = {};
  let repeated = 0, retries = 0, unmatched = 0, comparable = 0;
  const lines = input.trim().split(/\r?\n/);
  if (lines.length > 10000) throw Error();
  for (const line of lines) {
    const [,kind,status,provider,match,count] = schema.exec(line) ?? [];
    if (!kind || (kind === 'command_execution') !== (match !== 'na')) throw Error();
    const n = Number(count);
    if (kind === 'run') providers[provider] = (providers[provider] ?? 0) + n;
    else demand[kind] = (demand[kind] ?? 0) + n;
    const bucket = outcomes[kind] ??= {};
    bucket[status] = (bucket[status] ?? 0) + n;
    if (includeProviderOutcomes) {
      const byKind = providerOutcomes[provider] ??= {};
      const byStatus = byKind[kind] ??= {};
      byStatus[status] = (byStatus[status] ?? 0) + n;
    }
    if (match === 'retry') retries += n;
    if (match === 'repeat' || match === 'retry') repeated += n;
    if (match === 'unknown') unmatched += n;
    else if (match !== 'na') comparable += n;
  }
  const ranked = Object.entries(demand).sort((a,b) => b[1] - a[1]);
  const report = { ranked, outcomes, providers, comparable, unmatched, repeated, retries };
  return includeProviderOutcomes ? { ...report, providerOutcomes } : report;
}

try {
  const includeProviderOutcomes = process.argv.slice(2).includes('--provider-outcomes');
  console.log(JSON.stringify(summarize(readFileSync(0, 'utf8'), includeProviderOutcomes), null, 2));
} catch {
  console.error('Invalid aggregate input');
  process.exitCode = 1;
}
