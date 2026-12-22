import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { loadPrimaryAgents, loadSubagentMetadata } = await jiti.import(
  "../../extensions/the-last-harness/prompts.ts",
);

export function loadPackagedAgents() {
  return [...loadPrimaryAgents().values(), ...loadSubagentMetadata()];
}

export function packagedAgent(name) {
  const agent = loadPackagedAgents().find((candidate) => candidate.name === name);
  if (!agent) {
    throw new Error(`packaged agent ${name} was not loaded from agents/ frontmatter`);
  }
  return agent;
}

export function packagedProviderDefault(name, provider) {
  const agent = packagedAgent(name);
  const entry = (agent.tlhModelDefaults ?? []).find((candidate) => candidate.provider === provider);
  const model = entry?.models?.find((candidate) => candidate.provider === provider);
  if (!entry || !model || typeof entry.effort !== "string" || entry.effort.length === 0) {
    throw new Error(`${name} is missing a packaged ${provider} model default`);
  }
  return {
    provider: model.provider,
    id: model.id,
    effort: entry.effort,
    ref: `${model.provider}/${model.id}`,
  };
}

export function currentPackagedModelIds() {
  const ids = new Set();
  for (const agent of loadPackagedAgents()) {
    for (const entry of agent.tlhModelDefaults ?? []) {
      for (const model of entry.models ?? []) {
        if (typeof model.id === "string" && model.id.length > 0) {
          ids.add(model.id);
        }
      }
    }
  }
  return [...ids].sort();
}
