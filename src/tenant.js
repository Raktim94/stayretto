// Which hosted hotel (tenant) a database belongs to. A leaf module, so payment code can ask without importing the hosting layer.
export const tenantSlugs = new WeakMap();
/** "my-hotel" -> "MY_HOTEL": the suffix of that hotel's environment variables. */
export const envSuffix = (slug) => slug.toUpperCase().replace(/[^A-Z0-9]/g, "_");
