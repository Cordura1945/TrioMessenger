// Aus einem freien Chat ein Projekt machen. Trio fragt dabei immer mit einer Karte nach.
export function projectTools() {
  return [
    {
      name: 'project_set',
      permission: 'write',
      description:
        'Macht aus diesem Chat ein Projekt oder ändert das Projekt dieses Chats. Nur benutzen, wenn die Projektleitung das will. Ohne repo und new_repo entsteht ein Projekt ohne Repository. Sie bestätigt mit einer Karte.',
      schema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'kurzer Projektname' },
          description: { type: 'string', description: 'Ziel, für wen, wichtige Vorgaben – so, dass jede KI das Projekt ohne den bisherigen Chat versteht' },
          repo: { type: 'string', description: 'vorhandenes Repository als besitzer/name (siehe github_repos)' },
          new_repo: { type: 'string', description: 'Name für ein neues, privates Repository' },
        },
        required: ['name', 'description'],
      },
      run: (args, ctx) => ctx.setProject(args),
    },
  ];
}
