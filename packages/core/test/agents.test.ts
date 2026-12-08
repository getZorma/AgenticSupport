import { test } from "node:test";
import assert from "node:assert/strict";
import { pickAgent, type Agent } from "../src/agents.ts";

const agent = (slug: string, name: string, extra: Partial<Agent> = {}) =>
  ({ id: slug, slug, name, visibility: "global", ownerUserId: null, ...extra }) as Agent;

const agents = [
  agent("assistent", "Assistent"),
  agent("it-support", "IT-Support"),
  agent("vertrieb", "Vertriebs-Team"),
  agent("hr", "HR-Team"),
  agent("mia", "Mia", { visibility: "personal", ownerUserId: "u1" }),
];

test("findet Agenten per Slug, Name oder Anfang", () => {
  assert.equal((pickAgent("it-support", agents, "u1") as any).agent.slug, "it-support");
  assert.equal((pickAgent("IT Support", agents, "u1") as any).agent.slug, "it-support");
  assert.equal((pickAgent("Vertriebs-Team", agents, "u1") as any).agent.slug, "vertrieb");
  assert.equal((pickAgent("vert", agents, "u1") as any).agent.slug, "vertrieb");
  assert.equal(pickAgent("buchhaltung", agents, "u1").kind, "not-found");
});

test("persönlich meint den eigenen Agenten", () => {
  assert.equal((pickAgent("persönlich", agents, "u1") as any).agent.slug, "mia");
  assert.equal((pickAgent("personal", agents, "u1") as any).agent.slug, "mia");
  assert.equal(pickAgent("personal", agents, "u2").kind, "no-personal");
});

test("mehrdeutige Eingabe", () => {
  const two = [...agents, agent("hr-recruiting", "HR-Recruiting")];
  const pick = pickAgent("hr-", two, "u1");
  assert.equal(pick.kind, "found"); // exakter Treffer "hr" gewinnt
  assert.equal(pickAgent("h", two, "u1").kind, "ambiguous");
});
