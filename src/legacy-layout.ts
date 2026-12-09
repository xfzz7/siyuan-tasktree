// Only files whose complete structure is known to contain view state may be
// discarded. Unknown properties or malformed values are retained for review.
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key))
const point = (value: unknown) => object(value) && exact(value, ['x', 'y']) &&
  typeof value.x === 'number' && Number.isFinite(value.x) && typeof value.y === 'number' && Number.isFinite(value.y)
const points = (value: unknown) => object(value) && Object.values(value).every(point)

export function isDiscardableLegacyLayout(value: unknown) {
  if (!object(value)) return false
  return Object.values(value).every(item => {
    if (!object(item) || !exact(item, ['positions', 'childPositions', 'collapsed', 'viewport', 'layout'])) return false
    if (item.positions !== undefined && !points(item.positions)) return false
    if (item.childPositions !== undefined && !points(item.childPositions)) return false
    if (item.collapsed !== undefined && (!Array.isArray(item.collapsed) || !item.collapsed.every(id => typeof id === 'string'))) return false
    if (item.viewport !== undefined && (!object(item.viewport) || !exact(item.viewport, ['x', 'y', 'zoom']) ||
      !point({ x: item.viewport.x, y: item.viewport.y }) || typeof item.viewport.zoom !== 'number' || !Number.isFinite(item.viewport.zoom))) return false
    if (item.layout !== undefined) {
      if (!object(item.layout) || !exact(item.layout, ['key', 'routes']) || typeof item.layout.key !== 'string' || !object(item.layout.routes)) return false
      if (!Object.values(item.layout.routes).every(route => Array.isArray(route) && route.every(point))) return false
    }
    return true
  })
}
