// What the dims schema cannot say: a dims document against the bundle's spec.json.
export const UNMEASURED = 'unmeasured';

/** Problems with a dims document given the bundle's `spec.json`; empty when sound. */
export const checkDims = (dims, spec) => {
    if (spec?.state !== UNMEASURED) return [];
    const ir = dims.inputReadiness;
    return [
        ...(ir.specClarity === UNMEASURED ? [] : [`spec.json is unmeasured: specClarity is ${ir.specClarity}, not unmeasured`]),
        ...(ir.band === UNMEASURED ? [] : [`spec.json is unmeasured: inputReadiness band is ${ir.band}, not unmeasured`]),
    ];
};
