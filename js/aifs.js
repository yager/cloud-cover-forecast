// ECMWF AIFS の雲量・風・降水（Open-Meteo のオープンデータ）。
// MSM の地図が終わった先の時刻（約15日先まで、6時間ごと、格子は約25km）に使う。
// 返す形は msm.js の MsmOmSource と同じなので、描画側は共通。
//
// 1コマのファイルは全球ぶんで約27MBあるので、日本周辺だけを範囲指定で読む。
// 変数の情報はファイル末尾にまとまっているので、末尾を1回で取る（TailBackend）。
// これをしないと、変数を名前で探すだけで往復が200回ほどになる。
import { OmFileReader, OmDataType } from '@openmeteo/file-reader';
import { TailBackend } from './s3-forecast.js';
import {
    LEVEL_VARIABLES, WIND_VARIABLES, PRECIP_VARIABLE,
    omUrl, toCloudBytes, toWindBytes, toPrecipBytes
} from './msm.js';

const OM_BASE = 'https://openmeteo.s3.amazonaws.com/data_spatial/ecmwf_aifs025_single';
const TIMEOUT_MS = 10000;

// ファイルは全球の 0.25° 格子（行0が南緯90°、列0が西経180°）
const GLOBAL = { nx: 1440, ny: 721, lon0: -180, lat0: -90 };

// そのうち読み出す範囲。MSM の地図と同じ日本周辺
export const AIFS_GRID = { nx: 121, ny: 101, lon0: 120, lat0: 22.5, dlon: 0.25, dlat: 0.25 };

const ROW_START = Math.round((AIFS_GRID.lat0 - GLOBAL.lat0) / AIFS_GRID.dlat);
const COL_START = Math.round((AIFS_GRID.lon0 - GLOBAL.lon0) / AIFS_GRID.dlon);

// 末尾から取る量。使う変数の情報は末尾から約90KBまでに入っている（実測）
const TAIL_BYTES = 128 * 1024;

// 降水は1ステップ（6時間）ぶんの合計で入っている
const HOURS_PER_STEP = 6;

export class AifsOmSource {
    constructor() {
        this.referenceTime = null;
        this.frames = new Map(); // validTime -> Promise<{grid, total, lower, middle, upper, wind, precip}>
    }

    // latest.json を読み、基準時刻と予報対象時刻の一覧を返す
    async loadIndex() {
        const res = await fetch(`${OM_BASE}/latest.json`, {
            cache: 'no-cache',
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (!res.ok) throw new Error(`latest.json: HTTP ${res.status}`);
        const latest = await res.json();
        this.referenceTime = new Date(latest.reference_time).toISOString();
        this.frames.clear();
        return {
            baseTime: this.referenceTime,
            times: latest.valid_times.map(t => new Date(t).toISOString())
        };
    }

    // 1コマ分を読む（同じコマは使い回す）
    loadFrame(validTime) {
        if (!this.frames.has(validTime)) {
            const promise = this._readFrame(validTime);
            promise.catch(() => this.frames.delete(validTime));
            this.frames.set(validTime, promise);
        }
        return this.frames.get(validTime);
    }

    async _readFrame(validTime) {
        const url = omUrl(OM_BASE, this.referenceTime, validTime);
        const reader = await OmFileReader.create(new TailBackend({ url, tailBytes: TAIL_BYTES }));
        try {
            const names = [
                ...Object.values(LEVEL_VARIABLES),
                WIND_VARIABLES.u, WIND_VARIABLES.v,
                PRECIP_VARIABLE
            ];
            const values = Object.fromEntries(await Promise.all(
                names.map(async (name) => [name, await readRegion(reader, name)])
            ));
            return {
                grid: AIFS_GRID,
                ...Object.fromEntries(Object.entries(LEVEL_VARIABLES)
                    .map(([level, name]) => [level, toCloudBytes(values[name])])),
                wind: toWindBytes(values[WIND_VARIABLES.u], values[WIND_VARIABLES.v]),
                precip: toPrecipBytes(values[PRECIP_VARIABLE], HOURS_PER_STEP)
            };
        } finally {
            reader.dispose();
        }
    }
}

// 1変数の、日本周辺ぶん（AIFS_GRID の並び）
async function readRegion(reader, name) {
    const variable = await reader.getChildByName(name);
    if (!variable) throw new Error(`${name} が見つかりません`);
    try {
        const dims = variable.getDimensions();
        if (dims[0] !== GLOBAL.ny || dims[1] !== GLOBAL.nx) {
            throw new Error(`${name} の格子が想定外です: ${dims.join('x')}`);
        }
        return await variable.read({
            type: OmDataType.FloatArray,
            ranges: [
                { start: ROW_START, end: ROW_START + AIFS_GRID.ny },
                { start: COL_START, end: COL_START + AIFS_GRID.nx }
            ]
        });
    } finally {
        variable.dispose();
    }
}
