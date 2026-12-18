// Conversion query parameter construction for the backend /convert endpoint.
// Maps 1:1 to the backend's accepted query parameters
// (`format`, `separate`, `rig`, `rigVersion`, `bendAccessories`, `subdivision`,
// `moreJoints`, `name` — see backend/convert.js). There is only one "split body
// parts" control: the `Separate assets` checkbox sends `separate=1`.

// True when a download/parts compatibility report says the loaded avatar
// wears layered clothing (backend deriveHasLayeredClothing === true). Used
// to auto-check "Bend accessories"; the user can still uncheck it, and an
// explicit choice always wins over this default.
export function compatibilityHasLayeredClothing(compatibility) {
    return Boolean(compatibility) &&
        compatibility.hasLayeredClothing === true;
}

export function buildConversionParams({
    rig = false,
    separate = false,
    subdivision = 0,
    moreJoints = false,
    bendAccessories = false,
    rigVersion = "classic",
    name = null
} = {}) {
    const params = new URLSearchParams();

    if (rig) params.set("rig", "1");
    if (separate) params.set("separate", "1");
    if (subdivision > 0) params.set("subdivision", String(subdivision));
    if (moreJoints) params.set("moreJoints", "1");
    if (rig) params.set("bendAccessories", bendAccessories ? "1" : "0");
    if (rig) {
        // Normalize: missing / empty / "classic" / unknown -> "classic";
        // only "standard" selects the Roblox Standard rig.
        const version = rigVersion === "standard" ? "standard" : "classic";
        params.set("rigVersion", version);
    }
    if (name) params.set("name", name);

    return params;
}
