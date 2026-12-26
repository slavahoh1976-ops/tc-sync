# Генератор таймкода

Отдельная программа VIDEO LAND в репозитории TC Sync (папка `generator/`). Resolume TC Sync PRO она не затрагивает: свои файлы, своя сборка, свои выпуски `gen-v…`.

**Скачать:** https://slavahoh1976-ops.github.io/tc-sync/generator/download/

- LTC звуком (SMPTE 12M): 23.976 / 24 / 25 / 29.97 DF / 29.97 ND / 30 DF / 30, уровень, канал, user bits, выбор аудиовыхода
- MTC: Quarter Frame + Full Frame при перемотке (loopMIDI / IAC)
- Art-Net Timecode (ArtTimeCode, порт 6454), broadcast или узел
- OSC: строка, 4 int, отдельные адреса, секунды, номер кадра; 48 / 50 / 59.94 / 60 fps — только OSC
- Свободный режим и время суток, старт / конец, стоп / луп / дальше, вперёд / назад, скорость, сдвиг на каждый выход
- Метки, 12 встроенных пресетов + свои, экспорт / импорт, экспорт LTC в WAV, горячие клавиши, автообновление

Windows 10/11 (установщик и без установки) и Mac (10.14 Mojave и новее, Intel и Apple Silicon).
В браузере (`index.html`) LTC и MTC работают сразу; Art-Net и OSC — через `node tc-bridge.js` → http://127.0.0.1:8765.

© Khokhryakov Viatcheslav · VIDEO LAND
