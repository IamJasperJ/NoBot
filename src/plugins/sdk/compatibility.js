// Existing v1 panels and preset adapters may opt into unqualified script names.
// The host data contract and permissions remain on NoBot.
export function exposeCompatibility(target, api) {
  Object.assign(target, api, { TavernHelper: api })
}
