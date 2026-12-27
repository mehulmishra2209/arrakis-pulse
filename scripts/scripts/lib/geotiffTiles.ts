/**
 * Thin GeoTIFF adapter (the only place that imports `geotiff`, which is a devDependency used by the offline
 * fetch script and its tests; it is never part of the browser bundle or the server runtime).
 * It validates the metadata the pipeline relies on instead of assuming it.
 */
import { fromArrayBuffer, fromUrl } from 'geotiff';
import type { GeoTIFF } from 'geotiff';
import type { Raster, WindowBox } from './terrainPipeline';

export interface TileMeta {
  name: string;
  bounds: [number, number, number, number];
  xRes: number;
  yRes: number;
  width: number;
  height: number;
  geographicCrs: number;
  verticalCrs: number | null;
  verticalDatumSource: 'embedded' | 'product-documentation';
  nodata: number | null;
}

export async function readTile(buf: ArrayBuffer, name: string, box: WindowBox, marginPx = 3): Promise<{ raster: Raster; meta: TileMeta }> {
  return readTileFromTiff(await fromArrayBuffer(buf), name, box, marginPx);
}

/** Opens a remote Cloud-Optimised GeoTIFF with HTTP range requests: only the header and the blocks the window needs are fetched. */
export async function openRemoteTile(url: string): Promise<GeoTIFF> {
  return fromUrl(url, { allowFullFile: false });
}

export async function readTileFromTiff(tiff: GeoTIFF, name: string, box: WindowBox, marginPx = 3): Promise<{ raster: Raster; meta: TileMeta }> {
  const img = await tiff.getImage();
  const keys = img.getGeoKeys() as Record<string, number | undefined>;
  if (keys.ProjectedCSTypeGeoKey !== undefined && keys.ProjectedCSTypeGeoKey !== 0 && keys.ProjectedCSTypeGeoKey !== 32767) throw new Error(`${name}: projected CRS ${keys.ProjectedCSTypeGeoKey}; expected geographic EPSG:4326`);
  const geographic = keys.GeographicTypeGeoKey;
  if (geographic !== 4326) throw new Error(`${name}: geographic CRS is ${geographic ?? 'missing'}, expected EPSG:4326 (WGS84)`);
  const vertical = keys.VerticalCSTypeGeoKey ?? null;
  if (vertical !== null && vertical !== 3855 && vertical !== 32767) throw new Error(`${name}: vertical CRS ${vertical} is not EGM2008 (EPSG:3855)`);
  if (keys.VerticalUnitsGeoKey !== undefined && keys.VerticalUnitsGeoKey !== 9001) throw new Error(`${name}: vertical units code ${keys.VerticalUnitsGeoKey} is not metres (9001)`);
  const [west, south, east, north] = img.getBoundingBox();
  const [rx, ry] = img.getResolution();
  const xRes = Math.abs(rx);
  const yRes = Math.abs(ry);
  const width = img.getWidth();
  const height = img.getHeight();
  const nodata = img.getGDALNoData();
  // Read only the pixels the window needs (plus a margin for the slope kernel).
  const x0 = Math.max(0, Math.floor((box.west - west) / xRes) - marginPx);
  const x1 = Math.min(width, Math.ceil((box.east - west) / xRes) + marginPx);
  const y0 = Math.max(0, Math.floor((north - box.north) / yRes) - marginPx);
  const y1 = Math.min(height, Math.ceil((north - box.south) / yRes) + marginPx);
  if (x1 <= x0 || y1 <= y0) throw new Error(`${name}: does not overlap the requested window`);
  const rasters = (await img.readRasters({ window: [x0, y0, x1, y1], samples: [0] })) as unknown as ArrayLike<number>[] & { width: number; height: number };
  return {
    raster: { name, west: west + x0 * xRes, north: north - y0 * yRes, xRes, yRes, width: x1 - x0, height: y1 - y0, data: rasters[0], nodata },
    meta: {
      name,
      bounds: [west, south, east, north],
      xRes,
      yRes,
      width,
      height,
      geographicCrs: geographic,
      verticalCrs: vertical === 32767 ? null : vertical,
      verticalDatumSource: vertical === 3855 ? 'embedded' : 'product-documentation',
      nodata,
    },
  };
}
