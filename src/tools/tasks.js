// Werkzeuge für das gemeinsame Aufgaben-Board.
import { AGENTS } from '../agents.js';

const ASSIGNEES = ['mensch', ...Object.keys(AGENTS)];
const MAX_NOTES = 4000;
const STATUSES = ['offen', 'in_arbeit', 'erledigt'];

export function taskTools() {
  return [
    {
      name: 'task_create',
      description:
        'Legt eine Aufgabe auf dem Board dieses Chats an und weist sie zu. Wird sie einem anderen KI-Mitglied zugewiesen, geht der Auftrag danach weiter.',
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Kurzer, konkreter Titel' },
          assignee: { type: 'string', enum: ASSIGNEES, description: '"mensch" für die Projektleitung' },
          notes: { type: 'string', description: 'Optionale Details' },
        },
        required: ['title', 'assignee'],
      },
      run(args, ctx) {
        const title = String(args.title || '').trim();
        const notes = String(args.notes || '');
        if (!title) return 'Fehler: Titel fehlt.';
        if (title.length > 200 || notes.length > MAX_NOTES) return `Fehler: Titel höchstens 200, Notiz höchstens ${MAX_NOTES} Zeichen. Nichts angelegt.`;
        const assignee = ASSIGNEES.includes(args.assignee) ? args.assignee : 'mensch';
        const task = ctx.tasks.create({ title, assignee, notes, createdBy: ctx.agentId });
        ctx.handoff(assignee);
        ctx.note(`📋 ${ctx.agentName} → ${ctx.displayName(assignee)}: #${task.id} ${title}`);
        return `Aufgabe #${task.id} angelegt.`;
      },
    },
    {
      name: 'task_update',
      description: 'Ändert Status, Zuständigkeit oder Notiz einer Aufgabe.',
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          status: { type: 'string', enum: STATUSES },
          assignee: { type: 'string', enum: ASSIGNEES },
          notes: { type: 'string' },
        },
        required: ['id'],
      },
      run(args, ctx) {
        const changes = {};
        if (STATUSES.includes(args.status)) changes.status = args.status;
        if (ASSIGNEES.includes(args.assignee)) changes.assignee = args.assignee;
        if (args.notes?.length > MAX_NOTES) return `Fehler: Notiz höchstens ${MAX_NOTES} Zeichen. Nichts geändert.`;
        if (typeof args.notes === 'string') changes.notes = args.notes;
        const task = ctx.tasks.update(Number(args.id), changes);
        if (!task) return `Aufgabe #${args.id} gibt es in diesem Chat nicht.`;
        if (changes.assignee) ctx.handoff(changes.assignee);
        const parts = [];
        if (changes.status) parts.push(labelStatus(changes.status));
        if (changes.assignee) parts.push(`→ ${ctx.displayName(changes.assignee)}`);
        if (parts.length) ctx.note(`📋 #${task.id} ${task.title}: ${parts.join(' ')}`);
        return `Aufgabe #${task.id} aktualisiert.`;
      },
    },
  ];
}

export function labelStatus(status) {
  return { offen: 'offen', in_arbeit: 'in Arbeit', erledigt: 'erledigt ✓' }[status] || status;
}
