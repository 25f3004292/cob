import type { DatabaseSync } from "node:sqlite";

export interface DataDictionaryColumn {
  name: string;
  type: string;
  description: string;
}

export interface DataDictionaryEntry {
  name: string;
  description: string;
  columns: DataDictionaryColumn[];
  examples: [string, string];
}

export interface DataDictionary {
  views: DataDictionaryEntry[];
}

export const DATA_DICTIONARY_DESCRIPTIONS: Readonly<
  Record<
    string,
    {
      description: string;
      columns: Readonly<Record<string, string>>;
      examples: readonly [string, string];
    }
  >
> = {
  v_runs: {
    description: "Agent Team runs with their goals, state, and task counts.",
    columns: {
      id: "Unique identifier of the run.",
      team_id: "Identifier of the project that owns the run.",
      state: "Current execution state of the run.",
      goal: "Goal the team was asked to complete.",
      planner_agent: "Agent assigned to plan and coordinate the run.",
      created_at: "Time the run was created.",
      updated_at: "Time the run was last updated.",
      tasks: "Total number of tasks belonging to the run.",
      tasks_done: "Number of tasks in the done state for the run.",
    },
    examples: [
      "SELECT id, state, goal FROM v_runs ORDER BY created_at DESC LIMIT 20;",
      "SELECT id, tasks, tasks_done FROM v_runs ORDER BY updated_at DESC LIMIT 20;",
    ],
  },
  v_tasks: {
    description:
      "Tasks assigned to agents within each run and their reported results.",
    columns: {
      run_id: "Identifier of the run that owns the task.",
      id: "Identifier of the task within its run.",
      state: "Current execution state of the task.",
      role: "Team role assigned to the task.",
      agent: "Agent assigned to execute the task.",
      member: "Named team member assigned to the task.",
      title: "Short title describing the task.",
      summary: "Summary from the task's completion report.",
      created_at: "Time the task was created.",
      finished_at: "Time the task finished, when available.",
    },
    examples: [
      "SELECT run_id, id, title, state FROM v_tasks ORDER BY created_at DESC LIMIT 20;",
      "SELECT run_id, id, summary FROM v_tasks WHERE state = 'done' LIMIT 20;",
    ],
  },
  v_members: {
    description:
      "Named project team members and their agent assignments and access settings.",
    columns: {
      team_id: "Identifier of the project that owns the member.",
      team: "Display name of the member's project.",
      name: "Name used to identify the team member.",
      role: "Team role assigned to the member.",
      agent: "Primary agent used by the member.",
      backup: "Backup agent used when the primary agent is unavailable.",
      full_access:
        "Whether the member has full access instead of an agent sandbox.",
    },
    examples: [
      "SELECT team, name, role, agent FROM v_members ORDER BY team, name;",
      "SELECT team_id, name, backup, full_access FROM v_members ORDER BY name;",
    ],
  },
  v_decisions: {
    description:
      "Decisions recorded during runs, including the chosen answer and reasoning.",
    columns: {
      run_id: "Identifier of the run in which the decision was recorded.",
      created_at: "Time the decision was recorded.",
      question: "Question that required a decision.",
      choice: "Answer or option selected for the decision.",
      why: "Reason given for the selected answer.",
    },
    examples: [
      "SELECT run_id, question, choice FROM v_decisions ORDER BY created_at DESC LIMIT 20;",
      "SELECT question, choice, why FROM v_decisions WHERE why IS NOT NULL LIMIT 20;",
    ],
  },
  v_team_chat: {
    description: "Run Team Chat messages from the user, agents, and Cobble.",
    columns: {
      run_id: "Identifier of the run that owns the message.",
      created_at: "Time the message was created.",
      author: "Kind of participant who wrote the message.",
      agent: "Agent associated with the message, when available.",
      role: "Team role associated with the message, when available.",
      member: "Named team member associated with the message, when available.",
      kind: "Category of the chat message.",
      text: "Stored text of the chat message.",
    },
    examples: [
      "SELECT run_id, author, text FROM v_team_chat ORDER BY created_at DESC LIMIT 20;",
      "SELECT run_id, member, kind, text FROM v_team_chat WHERE author = 'agent' LIMIT 20;",
    ],
  },
  v_your_chat: {
    description: "Project chat messages exchanged outside an individual run.",
    columns: {
      team_id: "Identifier of the project that owns the message.",
      created_at: "Time the message was created.",
      author: "Kind of participant who wrote the message.",
      agent: "Agent associated with the message, when available.",
      kind: "Category of the chat message.",
      text: "Stored text of the chat message.",
    },
    examples: [
      "SELECT team_id, author, text FROM v_your_chat ORDER BY created_at DESC LIMIT 20;",
      "SELECT team_id, created_at, text FROM v_your_chat WHERE author = 'user' LIMIT 20;",
    ],
  },
  v_events: {
    description:
      "Run events describing progress, checks, and other execution activity.",
    columns: {
      run_id: "Identifier of the run that owns the event.",
      created_at: "Time the event was recorded.",
      kind: "Category of the event.",
      task_id: "Identifier of the associated task, when available.",
      message: "Message describing the event.",
    },
    examples: [
      "SELECT run_id, kind, message FROM v_events ORDER BY created_at DESC LIMIT 20;",
      "SELECT run_id, task_id, message FROM v_events WHERE task_id IS NOT NULL LIMIT 20;",
    ],
  },
  team_search: {
    description:
      "Full-text search index over project chats, decisions, tasks, and run goals.",
    columns: {
      text: "Searchable text copied from the source record.",
      kind: "Category of source record represented by the search entry.",
      team_id: "Identifier of the project that owns the source record.",
      run_id:
        "Identifier of the source run, or an empty string for project chat.",
      ref: "Identifier of the source message, decision, task, or run.",
      created_at: "Creation time copied from the source record.",
    },
    examples: [
      "SELECT kind, ref, text FROM team_search WHERE team_search MATCH 'plan' ORDER BY rank LIMIT 20;",
      "SELECT team_id, run_id, kind, text FROM team_search ORDER BY created_at DESC LIMIT 20;",
    ],
  },
};

export function getDataDictionary(db: DatabaseSync): DataDictionary {
  const names = [
    "v_runs",
    "v_tasks",
    "v_members",
    "v_decisions",
    "v_team_chat",
    "v_your_chat",
    "v_events",
    "team_search",
  ];
  return {
    views: names.map((name) => {
      const documented = DATA_DICTIONARY_DESCRIPTIONS[name];
      // table_info returns public FTS columns without hidden implementation columns.
      const metadata = db.prepare(`PRAGMA table_info("${name}")`).all();
      if (!metadata.length)
        throw new Error(
          `Data dictionary object ${name} is missing or has no public columns; use an existing migrated Cobble database.`,
        );
      const columns = metadata.map((column) => {
        const columnName = String(column.name);
        const description = Object.hasOwn(documented.columns, columnName)
          ? documented.columns[columnName]
          : undefined;
        if (!description?.trim())
          throw new Error(
            `Undocumented column ${name}.${columnName}; add its description to DATA_DICTIONARY_DESCRIPTIONS in src/core/data-dictionary.ts.`,
          );
        return {
          name: columnName,
          type: String(column.type || "UNKNOWN"),
          description,
        };
      });
      return {
        name,
        description: documented.description,
        columns,
        examples: [...documented.examples] as [string, string],
      };
    }),
  };
}

export function formatDataDictionary(dictionary: DataDictionary): string {
  return dictionary.views
    .map((entry) =>
      [
        `${entry.name}: ${entry.description}`,
        ...entry.columns.map(
          (column) =>
            `  ${column.name} (${column.type}): ${column.description}`,
        ),
        "  Examples:",
        ...entry.examples.map((sql) => `    ${sql}`),
      ].join("\n"),
    )
    .join("\n\n");
}
