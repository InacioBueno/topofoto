# Topofoto

PWA de captura sequencial para fotogrametria terrestre (complemento de levantamento por drone).

- Mostra a foto anterior semitransparente, deslocada conforme a sobreposição alvo (padrão 70%).
- Guia de giro/inclinação pelos sensores do celular e disparo automático opcional.
- Cobertura: mapa (satélite/OSM) com o cone de cada foto e gráfico direção × inclinação por estação.
- JPG com EXIF: GPS (lat/lon/alt, erro horizontal), direção da imagem, data, focal 35 mm equivalente.
- Exporta ZIP com fotos + `posicoes.csv` + `metadados.json` (Metashape, RealityCapture, ODM).

Abrir no Chrome do Android → menu ⋮ → "Instalar app".

## Convenções do CSV
- `heading_deg`: azimute magnético da câmera (0 = Norte, sentido horário).
- `tilt_deg`: 0 = horizonte, positivo para cima.
- `h_acc_m`: precisão horizontal informada pelo GPS do aparelho.

Para precisão cartográfica, use pontos de controle (GCP) medidos com GNSS RTK visíveis nas fotos de chão e nas do drone.
