/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

'use strict';

import { load_file } from './file.js';

const { STL, OBJ, TMF, SVG, DXF } = load_file;
const CDH = 'Content-Disposition';

/**
 * Extract a filename from a Content-Disposition header value.
 * Prefers RFC 5987 filename* (stripping charset'lang' and percent-decoding)
 * and falls back to plain quoted or unquoted filename=.
 */
function parseContentDispositionFilename(header) {
    if (typeof header !== 'string') {
        return undefined;
    }
    const extMatch = /(?:^|;)\s*filename\*\s*=\s*([^;]+)/i.exec(header);
    if (extMatch) {
        const rawExtValue = extMatch[1].trim().replace(/^"(.*)"$/, '$1');
        const rfc5987Match = /^[^']*'[^']*'(.*)$/.exec(rawExtValue);
        if (rfc5987Match) {
            try {
                const decoded = decodeURIComponent(rfc5987Match[1].trim());
                if (decoded) {
                    return decoded;
                }
            } catch {
                // Ignore malformed percent-encoding and try plain filename= below.
            }
        }
    }
    const plainMatch = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(header);
    return plainMatch ? (plainMatch[1] || plainMatch[2]) : undefined;
}

export function load_url(url, options = {}) {
    return new Promise((resolve, reject) => {
        let xhr = new XMLHttpRequest();
        let file = options.file || options.filename || (((url.split('?')[0]).split('#')[0]).split('/')).pop();
        let ext = file.split('.').pop().toLowerCase();
        let deftype = ext === "obj" || ext === 'svg' || ext === 'dxf' ? "text" : "arraybuffer";
        let datatype = options.datatype || deftype;
        let formdata = options.formdata;

        function onloaded(event)  {
            if (event.target.status === 200 || event.target.status === 0)  {
                // getResponseHeader is case-insensitive and matches even the first header line
                let fname = parseContentDispositionFilename(xhr.getResponseHeader(CDH));
                if (fname) {
                    file = fname;
                    ext = file.split('.').pop().toLowerCase();
                }
                let data = event.target.response || event.target.responseText;
                // return raw data if indicated
                if (options.parse === false) {
                    return resolve(data, ext);
                }
                // Decode binary responses to UTF-8 text when Content-Disposition selects a text format
                if ((ext === 'obj' || ext === 'svg' || ext === 'dxf') && data instanceof ArrayBuffer) {
                    data = new TextDecoder('utf-8').decode(data);
                }
                try {
                    switch (ext) {
                        case "stl":
                            resolve([{
                                mesh: new STL().parse(data), file
                            }]);
                            break;
                        case "obj":
                            resolve(OBJ.parse(data).map(m => { return {mesh: m.toFloat32(), file} }));
                            break;
                        case "3mf":
                            TMF.parseAsync(data).then((meshes) => {
                                resolve(meshes.map(m => {
                                    return { mesh: m.faces.toFloat32(), file }
                                }));
                            }).catch(reject);
                            break;
                        case "svg":
                            resolve(SVG.parse(data, options).map(m => { return {mesh: m.toFloat32(), file} }));
                            break;
                        case "dxf":
                            resolve(DXF.parse(data, options).map(m => { return {mesh: m.toFloat32(), file} }));
                            break;
                        default:
                            reject(`unknown file type: "${ext}" from ${url}`);
                            break;
                    }
                } catch (error) {
                    reject(error);
                }
            } else {
                reject(event.target.statusText);
            }
        }

        xhr.addEventListener('load', onloaded, false);
        xhr.addEventListener('progress', function (event)  { }, false);
        xhr.addEventListener('error', () => reject(new Error(`failed to load ${url}`)), false);
        xhr.addEventListener('abort', () => reject(new Error(`aborted loading ${url}`)), false);
        xhr.addEventListener('timeout', () => reject(new Error(`timed out loading ${url}`)), false);

        // Preserve UTF-8 decoding for text formats; only use x-user-defined for binary fetches
        if (datatype !== 'text' && xhr.overrideMimeType) {
            xhr.overrideMimeType('text/plain; charset=x-user-defined');
        }

        xhr.open(formdata ? 'POST' : 'GET', url, true);
        xhr.responseType = datatype;
        xhr.send(formdata);
    });
}
