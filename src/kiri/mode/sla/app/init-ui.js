/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { $ } from '../../../../moto/webui.js';
import { api } from '../../../app/api.js';
import { getSLAFileExt } from '../core/formats.js';
import { estimatePrintTime } from '../work/meta.js';

export const SLA = {
    init,
    printDownload
}

export function init() {
    api.event.on("mode.set", (mode) => {
        if (mode === 'SLA') {
            api.ui.func.preview.classList.add('hide');
        } else {
            api.ui.func.preview.classList.remove('hide');
        }
    });
}

export function printDownload(output, api, names) {
    const { file, width, height, layers, volume } = output;
    const fileroot = names[0] || "print";
    const filename = `${fileroot}-${new Date().getTime().toString(36)}`;

    api.modal.show('xsla');

    let settings = api.conf.get(),
        process = settings.process,
        device = settings.device,
        // Share meta.js print time calculation so dialog and file headers agree
        total_sec = Math.round(estimatePrintTime(device, process, layers)),
        print_hrs = Math.floor(total_sec / 3600),
        print_min = Math.floor((total_sec % 3600) / 60),
        print_sec = (total_sec % 60).toString().padStart(2, '0'),
        download = $('print-sla');

    print_min = print_min.toString().padStart(2, '0');
    print_hrs = print_hrs.toString().padStart(2, '0');

    $('print-filename-sla').value = filename;
    $('print-volume').value = (volume / 1000).round(2);
    $('print-layers').value = layers;
    $('print-time').value = `${print_hrs}:${print_min}:${print_sec}`;

    let ext = getSLAFileExt(device);
    ext = ext.startsWith(".") ? ext : `.${ext}`;
    download.innerText = `${api.language.current.ex_dwnl || 'download'} ${ext}`;
    download.onclick = () => { saveFile(api, file, ext) };
}

function saveFile(api, file, ext) {
    api.util.download(file, $('print-filename-sla').value + ext);
    api.modal.hide();
}
