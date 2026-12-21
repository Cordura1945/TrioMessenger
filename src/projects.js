// Projekte. Ein Chat gehört zu höchstens einem Projekt und darf auch ganz ohne auskommen.
// Ein Projekt hat Name, Beschreibung und – wenn gewünscht – ein GitHub-Repository.
import { tooLong } from './settings.js';

export const PROJECT_LIMITS = { name: 60, description: 20_000, count: 50 };

const SCHEMA = `CREATE TABLE IF NOT EXISTS projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', repo TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL)`;

/** „https://github.com/a/b.git“ → „a/b“; leer bleibt leer; alles andere ist ein Fehler. */
export function cleanRepo(value) {
  const repo = String(value || '').trim().replace(/^(https:\/\/)?(www\.)?github\.com\//i, '').replace(/\/+$/, '').replace(/\.git$/, '');
  if (repo && !/^[\w-]+\/(?!\.+$)[\w.-]+$/.test(repo)) throw new Error(`„${repo.slice(0, 80)}“ ist kein Repository. Richtig ist besitzer/name, z. B. Cordura1945/TrioMessenger.`);
  return repo;
}

export class ProjectStore {
  constructor(sql) {
    this.sql = sql;
    sql.exec(SCHEMA);
  }

  list() {
    return this.sql.exec('SELECT id, name, description, repo FROM projects ORDER BY name COLLATE NOCASE').toArray();
  }

  get(id) {
    return id == null ? null : this.sql.exec('SELECT id, name, description, repo FROM projects WHERE id = ?', Number(id)).toArray()[0] || null;
  }

  create(fields) {
    const p = check({ name: '', description: '', repo: '' }, fields);
    if (this.list().length >= PROJECT_LIMITS.count) throw new Error(`Höchstens ${PROJECT_LIMITS.count} Projekte.`);
    const { id } = this.sql.exec('INSERT INTO projects (name, description, repo, created) VALUES (?, ?, ?, ?) RETURNING id', p.name, p.description, p.repo, Date.now()).toArray()[0];
    return this.get(id);
  }

  update(id, fields) {
    const current = this.get(id);
    if (!current) throw new Error('Dieses Projekt gibt es nicht mehr.');
    const p = check(current, fields);
    this.sql.exec('UPDATE projects SET name = ?, description = ?, repo = ? WHERE id = ?', p.name, p.description, p.repo, current.id);
    return this.get(current.id);
  }

  remove(id) {
    this.sql.exec('DELETE FROM projects WHERE id = ?', id);
  }
}

function check(current, fields) {
  const name = fields.name === undefined ? current.name : String(fields.name).trim();
  const description = fields.description === undefined ? current.description : String(fields.description).trim();
  if (!name) throw new Error('Das Projekt braucht einen Namen.');
  if (name.length > PROJECT_LIMITS.name) throw tooLong('Der Projektname', name, PROJECT_LIMITS.name);
  if (description.length > PROJECT_LIMITS.description) throw tooLong('Die Projektbeschreibung', description, PROJECT_LIMITS.description);
  return { name, description, repo: fields.repo === undefined ? current.repo : cleanRepo(fields.repo) };
}
