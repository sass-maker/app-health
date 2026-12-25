// A canonical catalog id survives display-name changes. Never use names to
// override another catalog mapping, including a partially migrated inventory.
export function matchAppHealthProject(apps, project) {
  const normalize = (name) => typeof name === 'string' ? name.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
  const exact = apps.filter(row => row?.catalog?.catalog_id === project.id);
  const candidates = exact.length ? exact : apps.filter(row => row && !('catalog' in row)
    && (row.app?.id === project.id || (normalize(project.name) && normalize(row.app?.name) === normalize(project.name))));
  if (candidates.length !== 1) return [];
  const id = candidates[0].app?.id;
  return typeof id === 'string' && id.trim() && apps.filter(row => row?.app?.id === id).length === 1 ? candidates : [];
}
