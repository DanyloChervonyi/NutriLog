# Starter Food Catalog

The initial catalog contains generic foods with values per 100 g. Values are rounded reference values based on generic entries in USDA FoodData Central's SR Legacy/Foundation collections; raw and cooked forms are separate products. Food composition varies by variety and preparation, so catalog values are estimates rather than product-label guarantees.

Source: [USDA FoodData Central](https://fdc.nal.usda.gov/). USDA requests attribution when its public-domain data is reused.

## Open Food Facts products

The catalog can also search [Open Food Facts](https://world.openfoodfacts.org/) on request. Imported products are stored by barcode so they can be reused by the diary; nutrition values are per 100 g and products missing calories, a macro value, or a photo are skipped. Product images link back to the Open Food Facts product page. Attribute the database to Open Food Facts under ODbL and display product-image attribution under CC BY-SA.

To bulk import products from the official JSONL export, run `node prisma/import-open-food-facts.mjs` from `apps/api`. The script resumes interrupted range downloads, keeps the compressed archive under the workspace `.cache` directory, streams records without unpacking the whole file, and upserts products by barcode in batches. Re-run the same command to resume a download or refresh imported products.
