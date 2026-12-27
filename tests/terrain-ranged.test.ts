/** Offline tests for the ranged-read path of terrain:fetch. SYNTHETIC rasters only: nothing here touches the network. */
import { describe, expect, it } from 'vitest';
import { fromArrayBuffer, writeArrayBuffer } from 'geotiff';
import { readTile, readTileFromTiff } from '../scripts/lib/geotiffTiles';
import { windowAround } from '../scripts/lib/terrainPipeline';
import { validateTerrainDataset } from '../server/terrainDatasets';
import { realShapedFile } from './terrain-helpers';

const RES = 0.0008333333;
const box = windowAround(21, 51);
function tile(): ArrayBuffer {
  const size = 480, data = new Float32Array(size * size);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) data[j * size + i] = 300 + i * 0.01 + j * 0.02;
  return writeArrayBuffer(data, {
    height: size, width: size, ModelPixelScale: [RES, RES, 0], ModelTiepoint: [0, 0, 0, 51, 21 + size * RES, 0],
    GTModelTypeGeoKey: 2, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326, VerticalCSTypeGeoKey: 3855, VerticalUnitsGeoKey: 9001,
    SamplesPerPixel: 1, BitsPerSample: [32], SampleFormat: [3], PhotometricInterpretation: 1, GDAL_NODATA: '-32767',
  } as never) as ArrayBuffer;
}

describe('ranged window read path', () => {
  it('reading through an already-opened GeoTIFF gives exactly the same pixels as reading a whole buffer', async () => {
    const buf = tile();
    const a = await readTile(buf, 'synthetic-tile', box);
    const b = await readTileFromTiff(await fromArrayBuffer(buf), 'synthetic-tile', box);
    expect(b.raster.width).toBe(a.raster.width);
    expect(b.raster.height).toBe(a.raster.height);
    expect(Array.from(b.raster.data as ArrayLike<number>)).toEqual(Array.from(a.raster.data as ArrayLike<number>));
    expect(b.meta).toEqual(a.meta);
  });
  it('the loader accepts hashScope "window-raster" and "tile-file", and rejects anything else', () => {
    const withScope = (scope: unknown) => realShapedFile(undefined, (f) => { (f.manifest.tiles[0] as Record<string, unknown>).hashScope = scope; });
    expect(() => validateTerrainDataset(withScope('window-raster'))).not.toThrow();
    expect(() => validateTerrainDataset(withScope('tile-file'))).not.toThrow();
    expect(() => validateTerrainDataset(withScope('whatever'))).toThrow();
  });
});
