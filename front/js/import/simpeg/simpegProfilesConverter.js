/**
 * Конвертер результатов SimPEG (.npz) в формат Profiles.dat (AP3DMT / Matlab).
 *
 * Модуль не зависит от DOM и JSZip на уровне чистых функций:
 *   - parseNpy(buf)                 -> { shape, data }
 *   - parseSimpegNpz(rawMap)        -> нормализованная структура
 *   - buildSimpegStations(npz)      -> станции с комплексными компонентами
 *   - buildProfilesDat(stations, periods) -> текст Profiles.dat
 *
 * Формат подтверждён построчно по эталонному Profiles.dat:
 *   файл состоит из двух секций (Full_Impedance и Full_Vertical_Components),
 *   каждая строка данных — 11 колонок фиксированной ширины:
 *     Period(12.6E) Code GG_Lat(12.7f) GG_Lon(12.7f) X(12.3f) Y(12.3f)
 *     Z(12.3f) Component Real(15.6E) Imag(15.6E) Error(15.6E)
 */

// ---------------------------------------------------------------------------
// .npy parser
// ---------------------------------------------------------------------------

// Ячейка считается воздушной, если rho > 1e6 Ом·м (sigma < 1e-6 См/м).
const AIR_SIGMA_CUT = 1e-6;

/**
 * Разбор одного .npy-буфера.
 * @param {Uint8Array} buf
 * @returns {{shape:number[], data:number[]}}
 */
export function parseNpy(buf) {
    const textDecoder = new TextDecoder();
    if (buf[0] !== 0x93 || textDecoder.decode(buf.slice(1, 6)) !== 'NUMPY') {
        throw new Error('Bad .npy magic');
    }
    const version = buf[6];
    let headerLen;
    let headerStart;
    if (version === 1) {
        headerLen = buf[8] | (buf[9] << 8);
        headerStart = 10;
    } else {
        headerLen = (buf[8] | (buf[9] << 8) | (buf[10] << 16) | (buf[11] << 24)) >>> 0;
        headerStart = 12;
    }
    const headerStr = textDecoder.decode(buf.slice(headerStart, headerStart + headerLen));

    const shapeMatch = headerStr.match(/'shape':\s*\(([^)]*)\)/);
    if (!shapeMatch) throw new Error('No shape in header');
    const shapeStr = shapeMatch[1].trim();
    const shape = shapeStr
        ? shapeStr.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n))
        : [];

    const dtypeMatch = headerStr.match(/'descr':\s*'([^']+)'/);
    if (!dtypeMatch) throw new Error('No dtype in header');
    const dtype = dtypeMatch[1];
    const littleEndian = dtype[0] !== '>';

    const dataOffset = headerStart + headerLen;
    const view = new DataView(buf.buffer, buf.byteOffset + dataOffset);

    let count = 1;
    for (const s of shape) count *= s;

    let bytesPer;
    let getter;
    if (dtype.endsWith('f8')) {
        bytesPer = 8;
        getter = (o) => view.getFloat64(o, littleEndian);
    } else if (dtype.endsWith('f4')) {
        bytesPer = 4;
        getter = (o) => view.getFloat32(o, littleEndian);
    } else if (dtype.endsWith('i8')) {
        bytesPer = 8;
        getter = (o) => Number(view.getBigInt64(o, littleEndian));
    } else if (dtype.endsWith('i4')) {
        bytesPer = 4;
        getter = (o) => view.getInt32(o, littleEndian);
    } else {
        throw new Error('Неподдерживаемый dtype: ' + dtype);
    }

    if (count === 0) return { shape, data: [] };

    const data = new Array(count);
    for (let i = 0; i < count; i++) data[i] = getter(i * bytesPer);

    return { shape, data };
}

// ---------------------------------------------------------------------------
// .npz structure
// ---------------------------------------------------------------------------

/**
 * Приводит модель к порядку z сверху вниз (как ждут функции ниже).
 *
 * discretize.TensorMesh хранит ячейки снизу вверх: воздух находится в конце
 * массива hz/sigma. Старые и ручные .npz могут быть уже сохранены сверху вниз.
 * Определяем ориентацию по положению сплошных воздушных слоёв.
 */
function normalizeModelOrientation(model) {
    if (!model) return model;

    const { sigma, hx, hy, hz } = model;
    const nX = hx.length;
    const nY = hy.length;
    const nZ = hz.length;
    const layerSize = nX * nY;

    const isAirLayer = (k) => {
        const start = k * layerSize;
        for (let idx = start; idx < start + layerSize; idx++) {
            if (sigma[idx] >= AIR_SIGMA_CUT) return false;
        }
        return true;
    };

    let topAir = 0;
    while (topAir < nZ && isAirLayer(topAir)) topAir++;

    let bottomAir = 0;
    while (bottomAir < nZ && isAirLayer(nZ - 1 - bottomAir)) bottomAir++;

    // Воздух в конце массива — это стандартный порядок SimPEG снизу вверх.
    if (bottomAir <= topAir) return model;

    const reversedSigma = new Array(sigma.length);
    for (let k = 0; k < nZ; k++) {
        const sourceK = nZ - 1 - k;
        for (let j = 0; j < nY; j++) {
            for (let i = 0; i < nX; i++) {
                const dst = i + j * nX + k * layerSize;
                const src = i + j * nX + sourceK * layerSize;
                reversedSigma[dst] = sigma[src];
            }
        }
    }

    return {
        ...model,
        sigma: reversedSigma,
        hz: hz.slice().reverse(),
    };
}

/**
 * Нормализация содержимого SimPEG .npz.
 * @param {Object<string,Uint8Array>} raw map имя_файла -> байты
 */
export function parseSimpegNpz(raw) {
    const get = (name) => (raw[name] ? parseNpy(raw[name]) : null);

    const frequencies = get('frequencies.npy');
    if (!frequencies) throw new Error('В .npz нет массива frequencies');

    const names = ['Zxx', 'Zxy', 'Zyx', 'Zyy'];
    const comp = {};
    for (const c of names) {
        const re = get(`${c}_real.npy`);
        const im = get(`${c}_imag.npy`);
        if (re && im) comp[c] = { re: re.data, im: im.data, shape: re.shape };
    }

    if (!comp.Zxy || !comp.Zyx) {
        throw new Error('В .npz нет обязательных компонент Zxy/Zyx');
    }

    const nFreq = frequencies.data.length;
    // Станции: либо по форме (nFreq, nStations), либо одна станция
    let nStations = 1;
    if (comp.Zxy.shape.length === 2 && comp.Zxy.shape[1] > 0) {
        nStations = comp.Zxy.shape[1];
    }

    // Отсутствующие Zxx/Zyy добиваем нулями (старые файлы)
    for (const c of names) {
        if (!comp[c]) {
            comp[c] = {
                re: new Array(nFreq * nStations).fill(0),
                im: new Array(nFreq * nStations).fill(0),
                shape: [nFreq, nStations],
            };
        }
    }

    // Типпер — опционален, ключи могут называться по-разному
    const tipper = {};
    for (const keys of [['Tx', 'TZX', 'Zx'], ['Ty', 'TZY', 'Zy']]) {
        for (const k of keys) {
            const re = get(`${k}_real.npy`);
            const im = get(`${k}_imag.npy`);
            if (re && im) {
                tipper[k === 'Tx' || k === 'TZX' || k === 'Zx' ? 'Tx' : 'Ty'] =
                    { re: re.data, im: im.data };
                break;
            }
        }
    }

    // Координаты станций
    let rxLocs = null;
    const rx = get('rx_locs.npy');
    if (rx) {
        if (rx.shape.length === 2 && rx.shape[1] >= 3) {
            rxLocs = [];
            for (let i = 0; i < rx.shape[0]; i++) {
                rxLocs.push([rx.data[3 * i], rx.data[3 * i + 1], rx.data[3 * i + 2]]);
            }
        } else if (rx.shape.length === 1 && rx.shape[0] >= 3) {
            rxLocs = [[rx.data[0], rx.data[1], rx.data[2]]];
        }
    }

    // Периоды: берём из файла, иначе считаем как 1/f
    const periodsArr = get('periods.npy');
    const periods = periodsArr
        ? periodsArr.data
        : frequencies.data.map((f) => 1 / f);

    // Модель проводимости и сетка (для объёмного просмотра) — опционально:
    // старые .npz могут не содержать sigma_model/mesh_*
    const sigma = get('sigma_model.npy');
    const hx = get('mesh_hx.npy');
    const hy = get('mesh_hy.npy');
    const hz = get('mesh_hz.npy');
    const meshOrigin = get('mesh_origin.npy');
    let model = null;
    if (sigma && hx && hy && hz &&
        sigma.data.length === hx.data.length * hy.data.length * hz.data.length) {
        model = {
            sigma: sigma.data,
            hx: hx.data,
            hy: hy.data,
            hz: hz.data,
            origin: meshOrigin ? meshOrigin.data : null,
        };
        model = normalizeModelOrientation(model);
    }

    return {
        frequencies: frequencies.data,
        periods,
        comp,
        tipper,
        rxLocs,
        nFreq,
        nStations,
        hasTipper: Boolean(tipper.Tx && tipper.Ty),
        model,
    };
}

// ---------------------------------------------------------------------------
// Stations
// ---------------------------------------------------------------------------

/** Коды станций вида "006-034" (шаг 4, старт 6) по уникальным X и Y. */
export function assignStationCodes(stations) {
    const uniqX = Array.from(new Set(stations.map((s) => Math.round(s.x)))).sort((a, b) => a - b);
    const uniqY = Array.from(new Set(stations.map((s) => Math.round(s.y)))).sort((a, b) => a - b);

    const codeFor = (val, list) => {
        const i = list.indexOf(val);
        const num = 6 + i * 4;
        return String(num).padStart(3, '0');
    };

    for (const s of stations) {
        s.code = `${codeFor(Math.round(s.x), uniqX)}-${codeFor(Math.round(s.y), uniqY)}`;
    }
    return stations;
}

/** Сборка станций с комплексными значениями компонент. */
export function buildSimpegStations(npz) {
    const { nFreq, nStations, comp, tipper, rxLocs } = npz;
    const stations = [];

    // Если в .npz есть сетка, станции обязаны быть настоящими: синтетические
    // координаты могут выпасть из grid'а → падение MATLAB (InterpMatTopo_MT)
    if (npz.model && (!rxLocs || rxLocs.length < nStations)) {
        throw new Error(`В .npz ${rxLocs ? rxLocs.length : 0} координат rx_locs на ${nStations} станций — невозможно построить геометрию`);
    }

    // AP3DMT: z положительна ВНИЗ от дневной поверхности (Read_Data_MT.m:
    // "z positive downwards, for elevation z is negative"); SimPEG: z вверх.
    // Преобразование: z_ap3dmt = zSurface − z_simpeg.
    const { zSurface } = simpegSurface(npz);

    for (let s = 0; s < nStations; s++) {
        let x;
        let y;
        let z;
        if (rxLocs && rxLocs[s]) {
            [x, y, z] = rxLocs[s];
        } else {
            x = s * 1000;
            y = 0;
            z = 0;
        }
        if (!isFinite(x) || !isFinite(y)) {
            throw new Error(`Станция ${s + 1}: некорректные координаты в rx_locs (NaN/Infinity)`);
        }
        if (!isFinite(z)) z = 0;
        const zDown = npz.model ? (zSurface - z) : z;

        // Данные лежат как (nFreq, nStations), то есть плоский индекс k*nStations + s
        const pick = (c, k) => {
            const idx = k * nStations + s;
            return { re: comp[c].re[idx], im: comp[c].im[idx] };
        };

        const st = {
            x, y, z: zDown, code: null,
            Zxx: [], Zxy: [], Zyx: [], Zyy: [], Tx: [], Ty: [],
        };
        for (let k = 0; k < nFreq; k++) {
            st.Zxx.push(pick('Zxx', k));
            st.Zxy.push(pick('Zxy', k));
            st.Zyx.push(pick('Zyx', k));
            st.Zyy.push(pick('Zyy', k));
        }

        if (npz.hasTipper) {
            for (let k = 0; k < nFreq; k++) {
                const idx = k * nStations + s;
                st.Tx.push({ re: tipper.Tx.re[idx], im: tipper.Tx.im[idx] });
                st.Ty.push({ re: tipper.Ty.re[idx], im: tipper.Ty.im[idx] });
            }
        } else {
            st.Tx = null;
            st.Ty = null;
        }

        stations.push(st);
    }

    return assignStationCodes(stations);
}

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

/**
 * Число в формате Python `%.6E` (JS toExponential даёт строчную 'e' и одну
 * цифру степени, а эталон требует 'E' и минимум две цифры: 1.000000E+01).
 */
export function exp6(v) {
    if (!isFinite(v)) v = 0;
    const s = v.toExponential(6);          // "1.000000e+1" / "-3.089081e+2"
    const m = s.match(/^(-?[\d.]+)e([+-])(\d+)$/);
    if (!m) return s.toUpperCase();
    const mant = m[1];
    const sign = m[2];
    const digits = m[3].padStart(2, '0');  // минимум 2 цифры
    return `${mant}E${sign}${digits}`;
}

/** Строка данных фиксированной ширины (137 символов, как в эталоне). */
export function formatProfilesRow(period, code, lat, lon, X, Y, Z, comp, real, imag, err) {
    return (
        exp6(period).padStart(12, ' ') + ' ' +
        String(code).padEnd(7, ' ') + ' ' +
        lat.toFixed(7).padStart(12, ' ') + ' ' +
        lon.toFixed(7).padStart(12, ' ') + ' ' +
        X.toFixed(3).padStart(12, ' ') + ' ' +
        Y.toFixed(3).padStart(12, ' ') + ' ' +
        Z.toFixed(3).padStart(12, ' ') + ' ' +
        comp + ' ' +
        exp6(real).padStart(15, ' ') + ' ' +
        exp6(imag).padStart(15, ' ') + ' ' +
        exp6(err).padStart(15, ' ')
    );
}

/** Масса-молекулярная константа mu0 — конвертация SI (V/A) → AP3DMT ([V/m]/[T]). */
const MU0 = 4e-7 * Math.PI; // 1.2566370614359172e-6

/**
 * Конвенция знаков SimPEG → AP3DMT (проверено по эталонному Profiles.dat):
 *   - SimPEG (Simulation3DPrimarySecondary) выдаёт Z с фазой ≈ -134° для
 *     полупространства; AP3DMT-эталон имеет фазу ≈ -45°.
 *   - Преобразование: Z_AP3DMT = -conj(Z_SimPEG) / mu0
 *       re_AP3DMT = -re_SimPEG / mu0,  im_AP3DMT = +im_SimPEG / mu0.
 *   - Типпер T = Hz/Hx безразмерен (H/H), НЕ делится на mu0;
 *     преобразование: T_AP3DMT = conj(T_SimPEG).
 */
export function simpegToAp3dmtZ(re, im) {
    return { re: -re / MU0, im: im / MU0 };
}

export function simpegToAp3dmtT(re, im) {
    return { re, im: -im };
}

/** Полный текст Profiles.dat: секция импеданса + секция типпера. */
export function buildProfilesDat(stations, periods) {
    const nFreq = periods.length;
    // Ключи станций в смешанном регистре ('Zxy'), а в файл пишется верхний ('ZXY')
    const comps = ['Zxx', 'Zxy', 'Zyx', 'Zyy'];

    // Шапка секции. Строка единиц отличается: у импеданса '[V/m]/[T]',
    // у вертикальных компонент — '[]'. Строки '[V/A]' в эталоне НЕТ.
    const sectionHeader = (section, unitsLine) =>
        '#  Synthetic 3D MT data written in Matlab\n' +
        '#  Period(s) Code GG_Lat GG_Lon X(m) Y(m) Z(m) Component Real Imag Error\n' +
        `>  ${section}\n` +
        '>  exp(-i\\omega t)         \n' +
        `>  ${unitsLine}\n`;

    const sectionTail = (nStations) =>
        '>   0.000\n' +
        '>     0.0000000    0.0000000    0.000\n' +
        `>  ${nFreq} ${nStations}\n`;

    let out = '';

    // --- секция 1: импеданс ---
    out += sectionHeader('Full_Impedance', '[V/m]/[T]');
    out += sectionTail(stations.length);

    for (let k = 0; k < nFreq; k++) {
        const period = periods[k];
        for (const st of stations) {
            // Общая ошибка на станцию-период для всех 4 компонент Z
            // (как в эталоне: 5% от |Zxy| после конвертации)
            const zxy = st.Zxy[k];
            const zxyConv = simpegToAp3dmtZ(zxy.re, zxy.im);
            const zxyMag = Math.hypot(zxyConv.re, zxyConv.im);
            const err = Math.max(zxyMag * 0.05, 1e-30);

            for (const name of comps) {
                const v = st[name][k];
                const conv = simpegToAp3dmtZ(v.re, v.im);
                out += formatProfilesRow(
                    period, st.code, 0, 0, st.x, st.y, st.z,
                    name.toUpperCase(), conv.re, conv.im, err,
                ) + '\n';
            }
        }
    }

    // --- секция 2: вертикальные компоненты (типпер) ---
    // Типпер безразмерен — БЕЗ деления на mu0; конвертация conj(T).
    if (stations.some((s) => s.Tx && s.Ty)) {
        out += sectionHeader('Full_Vertical_Components', '[]');
        out += sectionTail(stations.length);

        for (let k = 0; k < nFreq; k++) {
            const period = periods[k];
            for (const st of stations) {
                if (!st.Tx || !st.Ty) continue;
                const tx = simpegToAp3dmtT(st.Tx[k].re, st.Tx[k].im);
                const ty = simpegToAp3dmtT(st.Ty[k].re, st.Ty[k].im);
                out += formatProfilesRow(
                    period, st.code, 0, 0, st.x, st.y, st.z,
                    'TX', tx.re, tx.im, 0.03,
                ) + '\n';
                out += formatProfilesRow(
                    period, st.code, 0, 0, st.x, st.y, st.z,
                    'TY', ty.re, ty.im, 0.03,
                ) + '\n';
            }
        }
    }

    return out;
}

/** Сводка для интерфейса: кажущееся сопротивление и фаза по станции. */
export function computeSimpegQc(npz, stations, stationIndex = 0) {
    const mu0 = 4e-7 * Math.PI;
    const st = stations[stationIndex];
    const rows = [];
    for (let k = 0; k < npz.nFreq; k++) {
        const z = st.Zxy[k];
        const rho = (z.re * z.re + z.im * z.im) / (mu0 * 2 * Math.PI * npz.frequencies[k]);
        rows.push({
            period: npz.periods[k],
            rho,
            phase: Math.atan2(z.im, z.re) * 180 / Math.PI,
        });
    }
    return rows;
}

// ---------------------------------------------------------------------------
// Coarse.dat напрямую из сетки SimPEG (.npz)
// ---------------------------------------------------------------------------

/** Формат +1.00000E+02 (5 знаков, E+XX, ведущий +). */
function exp5plus(v) {
    if (!isFinite(v) || v <= 0) v = 1e-30;
    const s = v.toExponential(5);
    const m = s.match(/^(\d\.\d{5})e([+-])(\d+)$/);
    if (!m) return '+1.00000E+02';
    return `+${m[1]}E${m[2]}${m[3].padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Требования AP3DMT (проверено по исходникам ReadModel_MT.m, Read_Data_MT.m,
// InterpMatTopo_MT.m, Parameter_File.m):
//  1. Coarse.dat содержит ТОЛЬКО землю: программа сама добавляет nzAir=10
//     воздушных слоёв (Parameter_File.m) поверх модели; поверхность земли =
//     верх файла = z=0. Воздушные ячейки SimPEG в файл писать нельзя.
//  2. z положительна ВНИЗ ("z is +ve downward", ReadModel_MT.m); станции выше
//     поверхности имеют отрицательный Z (Read_Data_MT.m).
//  3. airthk = grid_air_alpha.^(0:nzAir-1) .* M1.c(1:nzAir) — в файле должно
//     быть не меньше 10 z-слоёв, иначе MATLAB упадёт на размерах матриц.
//  4. Индексы интерполяции InterpMatTopo_MT: ind = find(grid <= coord).end и
//     затем (ix-2), a(ix+1), cxgH(ix+1), T(11) c ix+2 ... Станция НА КРАЮ
//     сетки (или в первых 1.5 ячейках от края) даёт пустой find / индекс < 2
//     → "Array indices must be positive integers" (строка 362). Безопасная
//     зона: [origin + a1 + a2/2, край − aN − a(N-1)/2] по каждой оси X/Y.
// ---------------------------------------------------------------------------
const AIR_RHO_CUT = 1e6;              // rho ≥ 1e6 Ом·м считается воздухом
const GROUND_BACKGROUND_RHO = 100;    // фон для маскированных ячеек (как в эталоне)
const MIN_NZ_FOR_AIR = 10;            // nzAir=10: нужно c(1:10) (ReadModel_MT.m:81)
const PAD_GROWTH = 1.3;               // рост добавляемых ячеек наружу
const MAX_PAD_CELLS = 32;             // предохранитель цикла добивки
const STATION_MARGIN_EPS = 1e-6;

/**
 * Число верхних слоёв сетки .npz, целиком состоящих из воздуха/маски
 * (слой считается воздушным, если ВСЕ его ячейки не являются землёй).
 */
function countAirLayersTop(model) {
    const { sigma, hx, hy, hz } = model;
    const nX = hx.length, nY = hy.length, nZ = hz.length;
    let air = 0;
    for (let k = 0; k < nZ; k++) {                // k=0 — верхний слой (top-to-bottom)
        let allAir = true;
        for (let j = 0; j < nY && allAir; j++) {
            for (let i = 0; i < nX && allAir; i++) {
                const s = sigma[i + j * nX + k * nX * nY];
                const rho = s > 0 ? 1 / s : NaN;
                if (isFinite(rho) && rho < AIR_RHO_CUT) allAir = false;
            }
        }
        if (!allAir) break;
        air++;
    }
    return air;
}

/**
 * Высота дневной поверхности сетки SimPEG (z вверх) и число воздушных
 * слоёв. Без mesh_origin предполагаем центрированную сетку ('CCN') —
 * поверхность на z=0.
 */
export function simpegSurface(npz) {
    if (!npz.model) return { zSurface: 0, airLayers: 0 };
    const { hz, origin } = npz.model;
    const airLayers = countAirLayersTop(npz.model);
    // Ground слои идут после воздушных: hz[airLayers .. nZ-1]
    let ground = 0;
    for (let k = airLayers; k < hz.length; k++) ground += hz[k];
    // zSurface = origin[2] + толщина всех подземных слоёв
    // (origin[2] — дно модели в SimPEG; при top-to-bottom hz это нижняя граница)
    const zSurface = origin ? (origin[2] || 0) + ground : 0;
    return { zSurface, airLayers };
}

/**
 * Coarse.dat напрямую из сетки .npz (та же mesh, что решалась в SimPEG),
 * приведённая к требованиям AP3DMT:
 *   - воздушные слои SimPEG ОТРЕЗАЮТСЯ (AP3DMT добавляет воздух сам);
 *   - маскированные/воздушные ячейки внутри земли → фоновые 100 Ом·м;
 *   - сетка добивается по X/Y, пока все станции не окажутся в безопасной
 *     зоне (≥1.5 ячейки от каждого края) — иначе InterpMatTopo_MT падает
 *     с "Array indices must be positive integers";
 *   - если слоёв земли < 10 — дно добивается (нужно для airthk).
 * z — сверху вниз (требование формата Coarse.dat).
 * Возвращает { content, nX, nY, nZ, airLayersRemoved, pad, backgroundFilled,
 * originX, originY } или null, если в .npz нет модели.
 */
export function buildCoarseFromSimpeg(npz) {
    if (!npz.model) return null;
    const { sigma, hx, hy, hz, origin } = npz.model;
    const nX0 = hx.length, nY0 = hy.length, nZ0 = hz.length;

    const { airLayers } = simpegSurface(npz);
    const nGround = nZ0 - airLayers;
    if (nGround < 2) {
        throw new Error('В сетке .npz нет подповерхностных слоёв (весь объём — воздух)');
    }

    // z сверху вниз: воздушные слои уже отрезаны, начинаем с первого
    // подземного слоя. После parseSimpegNpz порядок всегда top-to-bottom.
    const zCells = [];
    for (let k = airLayers; k < nZ0; k++) zCells.push(hz[k]);

    // rho[kTop][j][i]; воздух/NaN/σ≤0 внутри земли → фоновое значение
    let backgroundFilled = 0;
    const grid = [];
    for (let k = airLayers; k < nZ0; k++) {
        const layer = [];
        for (let j = 0; j < nY0; j++) {
            const row = [];
            for (let i = 0; i < nX0; i++) {
                const s = sigma[i + j * nX0 + k * nX0 * nY0];
                const rho = s > 0 ? 1 / s : NaN;
                if (isFinite(rho) && rho > 0 && rho < AIR_RHO_CUT) {
                    row.push(rho);
                } else {
                    row.push(GROUND_BACKGROUND_RHO);
                    backgroundFilled++;
                }
            }
            layer.push(row);
        }
        grid.push(layer);
    }

    // Дно: минимум MIN_NZ_FOR_AIR слоёв (ReadModel_MT.m строит airthk из c(1:10))
    let deepPad = 0;
    while (zCells.length < MIN_NZ_FOR_AIR && deepPad < 64) {
        const last = zCells[zCells.length - 1];
        zCells.push(last * PAD_GROWTH);
        grid.push(grid[grid.length - 1].map(row => row.slice())); // копия deepest слоя
        deepPad++;
    }

    // Сетка и origin
    let xCells = hx.slice();
    let yCells = hy.slice();
    const sum = arr => arr.reduce((a, b) => a + b, 0);
    let ox = origin ? origin[0] : -sum(xCells) / 2;
    let oy = origin ? origin[1] : -sum(yCells) / 2;

    // Станции — для добивки краёв. Без rx_locs геометрию не гарантировать.
    if (!npz.rxLocs || !npz.rxLocs.length) {
        throw new Error('В .npz нет rx_locs — невозможно совместить станции с сеткой');
    }
    const stX = npz.rxLocs.map(r => r[0]);
    const stY = npz.rxLocs.map(r => r[1]);
    if (stX.some(v => !isFinite(v)) || stY.some(v => !isFinite(v))) {
        throw new Error('В rx_locs есть NaN/Infinity координаты — проверьте .npz');
    }
    const minX = Math.min(...stX), maxX = Math.max(...stX);
    const minY = Math.min(...stY), maxY = Math.max(...stY);

    // Добивка X/Y наружу геометрически растущими ячейками + продление rho
    // копированием краевых значений. Условие безопасности (InterpMatTopo_MT):
    //   запад:  minX − ox ≥ a(1) + a(2)/2
    //   восток: (ox + Σa) − maxX ≥ a(N) + a(N−1)/2
    const needLo = cells => cells[0] + (cells[1] ?? cells[0]) / 2 + STATION_MARGIN_EPS;
    const needHi = cells => cells[cells.length - 1] +
        (cells[cells.length - 2] ?? cells[cells.length - 1]) / 2 + STATION_MARGIN_EPS;

    let padW = 0, padE = 0, padS = 0, padN = 0;
    let guard = 0;
    while (minX - ox < needLo(xCells) && guard++ < MAX_PAD_CELLS) {
        const c = xCells[0] * PAD_GROWTH;
        ox -= c;
        xCells.unshift(c);
        for (const layer of grid) for (const row of layer) row.unshift(row[0]);
        padW++;
    }
    guard = 0;
    while ((ox + sum(xCells)) - maxX < needHi(xCells) && guard++ < MAX_PAD_CELLS) {
        const c = xCells[xCells.length - 1] * PAD_GROWTH;
        xCells.push(c);
        for (const layer of grid) for (const row of layer) row.push(row[row.length - 1]);
        padE++;
    }
    guard = 0;
    while (minY - oy < needLo(yCells) && guard++ < MAX_PAD_CELLS) {
        const c = yCells[0] * PAD_GROWTH;
        oy -= c;
        yCells.unshift(c);
        for (const layer of grid) layer.unshift(layer[0].slice());
        padS++;
    }
    guard = 0;
    while ((oy + sum(yCells)) - maxY < needHi(yCells) && guard++ < MAX_PAD_CELLS) {
        const c = yCells[yCells.length - 1] * PAD_GROWTH;
        yCells.push(c);
        for (const layer of grid) layer.push(layer[layer.length - 1].slice());
        padN++;
    }

    // Финальная проверка геометрии — лучше ошибка в браузере, чем падение
    // MATLAB через несколько часов расчёта
    const nX = xCells.length, nY = yCells.length, nZ = zCells.length;
    const errs = [];
    if (minX - ox < needLo(xCells)) errs.push(`станции выходят за западный край сетки (X=${minX})`);
    if ((ox + sum(xCells)) - maxX < needHi(xCells)) errs.push(`станции выходят за восточный край сетки (X=${maxX})`);
    if (minY - oy < needLo(yCells)) errs.push(`станции выходят за южный край сетки (Y=${minY})`);
    if ((oy + sum(yCells)) - maxY < needHi(yCells)) errs.push(`станции выходят за северный край сетки (Y=${maxY})`);
    if (errs.length) {
        throw new Error(`Сетка .npz слишком мала для станций: ${errs.join('; ')}`);
    }

    const ts = new Date().toISOString().split('T')[0];
    let content = `Coarse model written by SimPEG ${ts}\n`;
    content += `${nX} ${nY} ${nZ} 0   LINEAR\n`;
    content += xCells.map(v => v.toFixed(2)).join(' ') + '\n';
    content += yCells.map(v => v.toFixed(2)).join(' ') + '\n';
    content += zCells.map(v => v.toFixed(2)).join(' ') + '\n';
    // Блоки rho: на слой nY строк по nX значений, пустая строка между слоями.
    // Порядок колонок/строк — как у coarseGenerator (эталонный путь).
    const blocks = grid.map(layer =>
        layer.map(row => row.map(v => exp5plus(v)).join(' ')).join('\n'));
    content += blocks.join('\n\n') + '\n';
    // Origin = западно-южный угол модели; z=0 — поверхность (воздух AP3DMT
    // достроит сам вверх от неё).
    content += `${ox.toFixed(2)} ${oy.toFixed(2)} 0.00\n`;

    console.log(`[SIMPEG→COARSE] ${nX0}×${nY0}×${nZ0} → ${nX}×${nY}×${nZ}: ` +
        `воздуха срезано ${airLayers} сл., добивка X −${padW}/+${padE}, Y −${padS}/+${padN}, ` +
        `дно +${deepPad}, фон вместо маски ${backgroundFilled} яч.`);

    return {
        content, nX, nY, nZ,
        airLayersRemoved: airLayers,
        pad: { west: padW, east: padE, south: padS, north: padN, deep: deepPad },
        backgroundFilled,
        originX: ox, originY: oy,
    };
}

/** Высокоуровневая функция: сырые .npy байты -> текст Profiles.dat. */
export function convertSimpegToProfiles(raw) {
    const npz = parseSimpegNpz(raw);
    const stations = buildSimpegStations(npz);
    const profiles = buildProfilesDat(stations, npz.periods);
    const qc = computeSimpegQc(npz, stations);
    return { npz, stations, profiles, qc };
}

// ---------------------------------------------------------------------------
// Объёмная модель для ResultViewer (тот же стиль, что у готовых решений)
// ---------------------------------------------------------------------------

/**
 * Модель проводимости SimPEG в формате ResultViewer:
 *   { nX, nY, nZ, xCells, yCells, zCells, rhoValues }
 * zCells идут сверху вниз (k=0 — поверхность), как ждёт ResultViewer;
 * дискретизация discretize хранит ячейки снизу вверх, поэтому z-ось
 * и z-срезы sigma разворачиваются. rho = 1/sigma; ячейки воздуха
 * (rho > 1e6) помечаются NaN и не рисуются — цветовая шкала охватывает
 * только подповерхностную модель.
 */
export function buildSimpegModelData(npz) {
    if (!npz.model) return null;
    const { sigma, hx, hy, hz } = npz.model;
    const nX = hx.length;
    const nY = hy.length;
    const nZ = hz.length;

    // top -> bottom для зрителя (k=0 — поверхность)
    // В .npz hz[0] = верхний слой, поэтому прямой порядок = сверху вниз.
    const zCells = [];
    for (let k = 0; k < nZ; k++) zCells.push(hz[k]);

    // sigma в .npz хранится в порядке Fortran (x быстрее всего):
    // idx = i + j*nX + k*nX*nY, k=0 — ВЕРХНИЙ слой; зрителю нужен idx
    // k*nX*nY + j*nX + i с k сверху вниз, т.е. k_viewer = k (прямой порядок)
    const AIR_RHO_CUT = 1e6;
    let rhoValues = new Array(nX * nY * nZ);
    for (let kv = 0; kv < nZ; kv++) {
        const k = kv;
        for (let j = 0; j < nY; j++) {
            for (let i = 0; i < nX; i++) {
                const s = sigma[i + j * nX + k * nX * nY];
                const rho = s > 0 ? 1 / s : NaN;
                rhoValues[kv * nX * nY + j * nX + i] =
                    (isFinite(rho) && rho < AIR_RHO_CUT) ? rho : NaN;
            }
        }
    }

    // Отрезаем верхние слои, состоящие целиком из воздуха: воздух в объёме
    // не рисуется, а его ячейки лишь раздувают границы кадра. Оставляем
    // первый слой, где есть хоть одна неподземная ячейка (поверхность).
    let firstSolid = 0;
    outer:
    for (let kv = 0; kv < nZ; kv++) {
        for (let idx = kv * nX * nY; idx < (kv + 1) * nX * nY; idx++) {
            if (isFinite(rhoValues[idx])) { firstSolid = kv; break outer; }
        }
    }
    let viewZ = zCells.slice(firstSolid);
    let viewRho = rhoValues.slice(firstSolid * nX * nY);

    return { nX, nY, nZ: nZ - firstSolid, xCells: [...hx], yCells: [...hy], zCells: viewZ, rhoValues: viewRho };
}
