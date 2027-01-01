// Skills shipped with StasiunAI. They live in code, so every install has them and nobody can edit or delete them.

export const creator = `---
name: stasiunai-create-skills
description: Create or update a skill from the user's request and what was learned in this conversation.
---
Use these instructions only when the user asks to create or update a skill.
Use the available context and ask only for missing information. When updating, keep the name and
any unchanged parts. Do not copy secrets or personal data.
Write reusable instructions, triggers, steps and a way to check the result, in the user's language.
Do not write files directly. End the reply with one fenced stasiunai-skill block that contains
the full SKILL.md, starting with the metadata lines and closing marker shown here:
---
name: skill-name
description: When to use this skill
---
Instructions go here. Use lowercase letters, digits and hyphens for the name, and never the name of a bundled StasiunAI skill. The user picks the location and approves the change.`;

const customizations = `---
name: stasiunai-customizations
description: Help the user set skill scope, agent choice and permission presets in StasiunAI, or find out why a setting does not apply to a chat.
---

# StasiunAI settings

Reply in the user's language. Labels in bold are quoted from the Indonesian UI.

1. Identify the outcome the user wants and read the StasiunAI session context (agent, model, preset, workspace, worktree) before giving directions.
2. Agent, model, reasoning and chat permission are set in the composer. Permission presets: **Plan** only reads, **Tanya** asks for approval per action, **Auto** works without asking (Claude Code still asks about a command its own safety guard cannot verify), including outside the working folder. The exception is a worktree or a chat with several folders: there, **Auto** and **Tanya** only write to the worktree or the folders selected for the chat (Claude Code and Codex enforce this, Antigravity relies on its CLI sandbox). Commands there run in a sandbox; when one is blocked, for example \`git push\` over SSH, the agent can ask to run it outside the sandbox, and the card offers **Izinkan sekali**, **Izinkan yang serupa di chat ini**, or **Tolak**. To change another folder of the project, select it with the folder pill in the composer. **Dari pengaturan** clears the chat's own choice.
3. Defaults for new chats are in **Pengaturan** in the sidebar, and a project can override them in its own settings. Chats that already have their own choice do not change.
4. Skills and MCP are managed on the **Plugin** page in the sidebar. **Global** applies to every project, while a project or folder location applies only there. When names match, the project version is used.
5. The status on the **Plugin** page is the default. For a single chat, open the **+** menu in the composer, choose **Skills** or **MCP**, and use the switch. The chat's choice overrides the default.
6. If a skill is not used, check its status, the chat switch, the scope and the working folder, then test it with \`/skill skill-name\` at the start of a message. Skills and MCP are not loaded in Side chat.`;

const guide = `---
name: stasiunai-guide
description: Answer how to use chats, agents, projects with several folders or repositories, worktrees, the Browser and GitHub issues panels, plans, artifacts, memory and remote access in StasiunAI.
---

# StasiunAI guide

Reply in the user's language. Labels in bold are quoted from the Indonesian UI.

1. When asked which app or agent is active, name StasiunAI and take the agent from the session context. StasiunAI runs Claude Code, Codex and Antigravity through their own CLIs.
2. The sidebar has **Chat baru** (⌘N), **Cari** (⌘K), **Plugin**, projects and conversations, **Arsip chat**, **Pengaturan** and quota. The composer has agent, model, reasoning, permission and a **+** menu for attachments, folder, Skills, MCP and projects.
3. The workspace panel on the right has **Perubahan**, **Git Graph**, **Rencana**, **Background Task**, **Terminal**, **Browser**, **Issue**, **Artefak**, **Memori** and **Side chat**. **Issue** shows the GitHub issues of the chat's repository. Send a side question with \`/btw question\`. Its answer stays out of the chat history.
4. In the desktop app, agents can use the **Browser** tab with **Tanya** and **Auto**. Local servers open directly. For other sites the user picks **Izinkan di chat ini** or **Tolak**. **Ambil alih** stops the agent's access until the turn ends.
5. Switching agents in the composer keeps the same chat. StasiunAI adds a handoff summary for the next agent.
6. A project can have several folders and repositories. In the project's menu in the sidebar, **Edit proyek** offers **Tambah folder lokal**, **Clone URL** and **Pilih dari GitHub**, and each folder has **Jadikan utama** and **Lepaskan**. The folder pill in the composer selects which folders a chat uses. The same menu has **Sematkan proyek**, and a chat's menu has **Pindahkan chat** to move it to another project.
7. For Git projects, the working folder pill in the composer offers the project folder or **Worktree terpisah**. With several repositories selected, each one gets its own worktree. In a worktree chat, the **Perubahan** panel offers **Handoff ke folder proyek**, **Commit**, **Buat branch** and **Buat PR**. Archiving a chat cleans up its worktree. Remaining changes are saved as a snapshot first.
8. Memory has session, project and global scopes. Suggested memories reach the agent only after approval. **Terapkan sekarang** sends memory changes to the running session.
9. Remote access lets the user open StasiunAI on this Mac from a phone or another Mac. Set it up in **Pengaturan**, tab **Remote**, then pair the phone with **Buat QR pairing** and approve the device with **Setujui**.
10. Save project results in the selected project folder or active worktree, and chat-only results in the output folder from the session context. Report final files with a line \`Artefak: /absolute/path\` so they appear in the **Artefak** panel.
11. End with one way to check the result. If you cannot confirm where a control is, say so.`;

const plugins = `---
name: stasiunai-plugins
description: Help the user add, review, enable or delete skills and MCP connectors in StasiunAI.
---

# StasiunAI plugins and connectors

Reply in the user's language. Labels in bold are quoted from the Indonesian UI.

1. Identify the type (skill or MCP connector) and scope. The **Plugin** page in the sidebar has the filters **Semua**, **Konektor** and **Skills**, and the locations **Semua lokasi**, **Global** and each project or folder.
2. **Tambahkan** offers **Konektor MCP**, **Buat skill** and **Buat skill dengan AI**. Connectors use an HTTP or HTTPS URL. The form does not support local (stdio) MCP programs.
3. A new connector starts off. Use **Tes koneksi** to see its tools, save it, then choose **Aktifkan** and allow its address. The user enters tokens and headers under **Autentikasi dan parameter**. Never ask for secrets in chat.
4. Active connectors load with the **Tanya** and **Auto** presets. In **Plan** the user must allow them first. Side chat does not load MCP. The Browser tools in the desktop app are built in and need no connector.
5. Each row's options menu has **Edit**, **Aktifkan** or **Nonaktifkan**, **Duplikat** for skills, **Info dan alat** for connectors, and **Hapus** with a confirmation. Skills marked **Bawaan** can be viewed and turned off, but not edited or deleted.
6. StasiunAI does not list skills, MCP servers or plugins installed directly in a CLI. Manage CLI plugins and marketplaces through that CLI.
7. Verify a skill with \`/skill skill-name\` at the start of a message, and a connector through its tool list.`;

const conversations = `---
name: stasiunai-conversations
description: Continue work from StasiunAI history or prepare a summary when the user reviews progress, reopens a chat or switches agents.
---

# History and handoff

Reply in the user's language. Labels in bold are quoted from the Indonesian UI.

1. Use the latest request, the available history and the StasiunAI handoff. Note the goal, decisions, finished work, check results and remaining work. The user's latest correction wins.
2. The same agent resumes its session. When the agent changes, StasiunAI writes a handoff summary automatically. Returning to an earlier agent resumes its old session with a summary of missed messages. **Padatkan konteks** on the context indicator starts a new session from a summary.
3. Check anything that may have changed, such as referenced files, before relying on it. Keep the user's changes and work only in the folders listed in the session context. When the chat uses worktrees, each repository has its own, so stay in those and not in the original folders.
4. For a summary, give concrete next steps and open decisions, including permission limits, the working folder and reusable test results. For a request to continue, do the steps already authorized.
5. To open an old chat, point to **Cari** (⌘K) or **Arsip chat** in the sidebar. Confirm that the chat, project and agent match. If **Worktree hilang** appears, the user can choose **Buat ulang worktree** or go back to the original folder.`;

export interface BuiltinSkill {
  name: string;
  text: string;
  request: RegExp;
}

/**
 * Bundled skills have no file an agent can open, so `request` decides when a prompt needs the full instructions.
 * Other prompts only carry the short description.
 */
export const builtinSkills: BuiltinSkill[] = [
  {
    name: 'stasiunai-create-skills', text: creator,
    request: /\b(?:buat|bikin|tulis|edit|ubah|perbarui|update|tambah|create|write|make|build|generate|improve)\w*\b.*\bskill|\bskill\w*\b.*\b(?:baru|create|update|edit|improve|perbarui|ubah|tambah)\b|\bstasiunai-create-skills\b/i,
  },
  {
    name: 'stasiunai-customizations', text: customizations,
    request: /\b(?:preset|perizinan|permissions?)\b|\b(?:atur|mengatur|pengaturan|setelan|settings?|cakupan|scope|configure)\b.*\b(?:skill|agen|model|reasoning|izin)|\b(?:ubah|ganti|pilih|change|switch|choose)\b.*\b(?:agents?|agen|model|reasoning|izin)\b|\bskill.*\b(?:tidak|nggak|gak|belum|not|isn't|doesn't)(?!\w)/i,
  },
  {
    name: 'stasiunai-guide', text: guide,
    request: /\b(?:cara|bagaimana|gimana|di ?mana|how|where|apa itu|what is)\b.*\b(?:stasiun ?ai|chat|agen|agents?|worktrees?|rencana|plans?|artefak|artifacts?|memori|memory|handoff|panel|sidebar)\b|\b(?:cara|bagaimana|gimana|di ?mana|how|where)\b.*(?:tambah|clone|hubungkan|lepas|pindah|sematkan|hapus|arsip|\b(?:add|connect|detach|move|pin|delete|archive)\b).*\b(?:proyek|projects?)\b|\b(?:cara|bagaimana|gimana|kenapa|mengapa|how|why|can.?t)\b.*\b(?:agen|agents?)\b.*\b(?:browser|situs|website|sites?)\b|\b(?:remote (?:akses|access)|akses remote|qr pairing)\b/i,
  },
  {
    name: 'stasiunai-conversations', text: conversations,
    request: /\b(?:handoff|chat lama|old chat)\b|\b(?:ringkas\w*|rangkum\w*|summar\w+)\b.*\b(?:chat|sesi|session|percakapan|conversation|progres|progress|riwayat|history|handoff|pekerjaan|work|tadi|kemarin)\b|\b(?:lanjutkan|teruskan|continue|resume)\b.*\b(?:chat|percakapan|conversation|sesi|session|pekerjaan|work|kemarin|yesterday|tadi)\b/i,
  },
  {
    name: 'stasiunai-plugins', text: plugins,
    request: /\b(?:plugin|konektor|connector|marketplace)\b|\b(?:tambah|pasang|hubungkan|aktifkan|nonaktifkan|hapus|kelola|atur|set|add|install|connect|enable|disable|remove|delete|manage|configure|review|tinjau)\b.*\bmcp\b|\bmcp\b.*\b(?:tambah|pasang|hubungkan|aktifkan|nonaktifkan|hapus|kelola|atur|add|install|connect|enable|disable|remove|delete|manage|configure)\b/i,
  },
];

export const isBuiltinSkill = (name: string): boolean => builtinSkills.some(skill => skill.name === name);

export const wantsBuiltinSkill = (name: string, prompt: string): boolean => Boolean(builtinSkills.find(skill => skill.name === name)?.request.test(prompt));
