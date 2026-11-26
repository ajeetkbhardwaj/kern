import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Logger } from "@kern/protocol";
import { nullLogger } from "@kern/protocol";

export interface SkillMeta {
  name: string;
  description: string;
  path: string;
  allowedTools?: string[];
}

export interface ProjectContext {
  agentsMd: Array<{ path: string; content: string }>;
  skills: SkillMeta[];
  diagnostics: string[];
}

export interface ResourceLoaderOptions {
  logger?: Logger;
  /** User-global skill directory override (defaults to `~/.kern/skills`). */
  userSkillsDir?: string;
  /** Extra skill search roots beyond the defaults. */
  extraSkillDirs?: string[];
  /** File names treated as project instructions, closest-wins. */
  instructionFiles?: string[];
}

const DEFAULT_INSTRUCTION_FILES = ["AGENTS.md"];
const SKILL_DIR_NAMES = [".kern/skills", ".agents/skills", ".pi/skills"];

/**
 * Discovers project instructions and skills. Runs once at session start
 * (and on explicit reload). Only metadata enters the system prompt;
 * full skill bodies are read on demand through the `read` tool.
 */
export class ResourceLoader {
  private readonly logger: Logger;
  private readonly userSkillsDir?: string;
  private readonly extraSkillDirs: string[];
  private readonly instructionFiles: string[];

  constructor(options: ResourceLoaderOptions = {}) {
    this.logger = options.logger ?? nullLogger;
    this.userSkillsDir = options.userSkillsDir;
    this.extraSkillDirs = options.extraSkillDirs ?? [];
    this.instructionFiles = options.instructionFiles ?? DEFAULT_INSTRUCTION_FILES;
  }

  async load(cwd: string): Promise<ProjectContext> {
    const diagnostics: string[] = [];
    const agentsMd = await this.discoverInstructions(cwd, diagnostics);
    const skills = await this.discoverSkills(cwd, diagnostics);
    return { agentsMd, skills, diagnostics };
  }

  private async discoverInstructions(cwd: string, diagnostics: string[]): Promise<ProjectContext["agentsMd"]> {
    const found: ProjectContext["agentsMd"] = [];
    const seen = new Set<string>();
    let dir = resolve(cwd);
    for (;;) {
      for (const file of this.instructionFiles) {
        const candidate = join(dir, file);
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        try {
          const st = await stat(candidate);
          if (!st.isFile()) continue;
          const content = await readFile(candidate, "utf8");
          // Unshift so the closest file ends up last (highest precedence).
          found.unshift({ path: candidate, content: content.slice(0, 20_000) });
        } catch {
          // Absent is the common case; ignore.
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
      // Stop above the home/project boundary creep: cap walk depth.
      if (found.length >= 4) break;
    }
    return found;
  }

  private async discoverSkills(cwd: string, diagnostics: string[]): Promise<SkillMeta[]> {
    const roots: string[] = [];
    for (const name of SKILL_DIR_NAMES) {
      roots.push(join(resolve(cwd), name));
    }
    roots.push(this.userSkillsDir ?? join(homedir(), ".kern", "skills"));
    roots.push(...this.extraSkillDirs);
    const byName = new Map<string, SkillMeta>();
    const visitedRoots = new Set<string>();
    for (const root of roots) {
      const normalizedRoot = resolve(root);
      if (visitedRoots.has(normalizedRoot)) continue;
      visitedRoots.add(normalizedRoot);
      let entries: string[];
      try {
        entries = await readdir(normalizedRoot);
      } catch {
        continue;
      }
      for (const entry of entries.sort()) {
        const skillFile = join(normalizedRoot, entry, "SKILL.md");
        try {
          const st = await stat(skillFile);
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
        try {
          const content = await readFile(skillFile, "utf8");
          const meta = parseSkillFrontmatter(content, skillFile);
          if (!meta) {
            diagnostics.push(`Skill at ${skillFile} missing name/description; skipped`);
            continue;
          }
          if (!byName.has(meta.name)) byName.set(meta.name, meta);
          else diagnostics.push(`Duplicate skill name "${meta.name}" at ${skillFile}; keeping first`);
        } catch (error) {
          diagnostics.push(`Failed to read skill ${skillFile}: ${String(error)}`);
        }
      }
    }
    return [...byName.values()];
  }
}

/** Minimal frontmatter parser: only `key: value` lines between --- fences. */
export function parseSkillFrontmatter(content: string, path: string): SkillMeta | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const fields: Record<string, string> = {};
  let allowedTools: string[] | undefined;
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1]!;
    const value = (m[2] ?? "").trim().replace(/^["']|["']$/g, "");
    fields[key] = value;
    if (key === "allowed-tools") {
      const inline = value.match(/^\[(.*)\]$/);
      allowedTools = inline
        ? (inline[1] ?? "").split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean)
        : value.split(/[\s,]+/).filter(Boolean);
    }
  }
  const name = fields["name"];
  const description = fields["description"];
  if (!name || !description) return null;
  const meta: SkillMeta = { name, description, path };
  if (allowedTools !== undefined) meta.allowedTools = allowedTools;
  return meta;
}

/** Render resource metadata as a system-prompt section. Catalog only. */
export function buildResourceSection(ctx: ProjectContext): string {
  const sections: string[] = [];
  if (ctx.agentsMd.length > 0) {
    const bodies = ctx.agentsMd.map((f) => `### ${f.path}\n${f.content}`).join("\n\n");
    sections.push(`<project_instructions>\n${bodies}\n</project_instructions>`);
  }
  if (ctx.skills.length > 0) {
    const catalog = ctx.skills
      .map((s) => `- ${s.name}: ${s.description} (path: ${s.path})`)
      .join("\n");
    sections.push(
      `<skills>\n${catalog}\n\nWhen a task matches a skill, use the read tool on its SKILL.md path before proceeding. A skill can be forced with /skill:name.\n</skills>`,
    );
  }
  return sections.join("\n\n");
}

/**
 * Expand a `/skill:<name> [prompt]` invocation against discovered project skills.
 * Returns `{ matched: false }` if the input is not a `/skill:...` invocation.
 */
export async function resolveSkillInvocation(
  input: string,
  cwd: string,
  loader: ResourceLoader = new ResourceLoader(),
): Promise<{ matched: boolean; skill?: SkillMeta; expandedPrompt?: string; error?: string }> {
  const m = input.trim().match(/^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/i);
  if (!m) return { matched: false };
  const targetName = (m[1] ?? "").trim();
  const remainder = (m[2] ?? "").trim();
  const project = await loader.load(cwd);
  const skill = project.skills.find((s) => s.name.toLowerCase() === targetName.toLowerCase());
  if (!skill) {
    const available = project.skills.map((s) => s.name).join(", ");
    return {
      matched: true,
      error: available
        ? `Unknown skill "${targetName}". Available skills: ${available}`
        : `Unknown skill "${targetName}" (no skills found in .kern/skills, .agents/skills, .pi/skills, or ~/.kern/skills).`,
    };
  }
  let body = "";
  try {
    body = (await readFile(skill.path, "utf8")).slice(0, 40_000);
  } catch (err) {
    return { matched: true, skill, error: `Failed to read skill "${skill.name}": ${String(err)}` };
  }
  const task = remainder || `Follow the instructions in skill "${skill.name}".`;
  const expandedPrompt = `<skill name="${skill.name}" path="${skill.path}">\n${body}\n</skill>\n\n${task}`;
  return { matched: true, skill, expandedPrompt };
}

