# ChaplinPDF

Aplicacion web para colocar una firma sobre documentos PDF y descargar una copia firmada. El PDF y la imagen de la firma se procesan localmente en el navegador; no se suben a ningun servidor.

## Funciones

- Carga de PDF mediante seleccion o arrastre.
- Vista previa de todas las paginas con navegacion y zoom.
- Carga de firmas en PNG, JPG o JPEG.
- Limpieza automatica del fondo, nitidez y cambio de tinta.
- Colocacion de varias firmas arrastrandolas o mediante el boton.
- Movimiento con el puntero o las flechas del teclado.
- Cambio de tamaño, orientacion y reemplazo de firmas.
- Deshacer y rehacer cambios.
- Vista previa del resultado y descarga del PDF firmado.

## Ejecutar el proyecto

No requiere instalacion ni compilacion. Se puede servir la carpeta con cualquier servidor HTTP local.

```bash
python3 -m http.server 8080
```

Abre `http://localhost:8080` en el navegador.

## Uso

1. Sube un PDF.
2. Sube una imagen de tu firma.
3. Ajusta la limpieza del fondo, la nitidez y el color si es necesario.
4. Coloca la firma en una o varias paginas.
5. Selecciona una firma para moverla, cambiar su tamaño u orientacion.
6. Pulsa **Confirmar y firmar** y revisa el resultado.
7. Pulsa **Descargar PDF firmado**.

El nombre del archivo descargado sera el original con el sufijo `-firmado.pdf`.

## Controles

| Accion | Control |
| --- | --- |
| Deshacer | `Ctrl/Cmd + Z` |
| Rehacer | `Ctrl/Cmd + Shift + Z` o `Ctrl + Y` |
| Eliminar firma seleccionada | `Suprimir` o `Retroceso` |
| Mover firma seleccionada | Flechas del teclado |
| Mover 10 puntos | `Shift + Flechas` |
| Zoom | Controles superiores o `Ctrl/Cmd + rueda` |

## Limites y formatos

- PDF: hasta 100 MB.
- Firma: PNG, JPG o JPEG, hasta 15 MB.
- La imagen se redimensiona automaticamente hasta una dimension maxima de 1400 px.
- El historial conserva hasta 100 estados.
- El archivo original no se modifica.

## Tecnologias

- HTML5, CSS y JavaScript sin framework.
- [PDF.js 3.11.174](https://mozilla.github.io/pdf.js/) para renderizar y visualizar PDF.
- [pdf-lib 1.17.1](https://pdf-lib.js.org/) para incrustar las firmas y generar el archivo final.

Estas librerias se cargan desde CDN y necesitan conexion a Internet la primera vez que se abre la aplicacion.
