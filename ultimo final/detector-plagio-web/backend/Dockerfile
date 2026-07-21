FROM node:20-bookworm
WORKDIR /app
RUN apt-get update && apt-get install -y \
    g++ \
    python3 \
    python3-pip \
    poppler-utils \
    tesseract-ocr \
    && rm -rf /var/lib/apt/lists/*
RUN pip3 install --break-system-packages --no-cache-dir \
    pypdf \
    pdfplumber \
    pymupdf \
    python-docx \
    pillow \
    pytesseract
COPY . .
RUN g++ -std=c++17 -Wall -Wextra -pedantic \
    cpp-engine/principal.cpp \
    cpp-engine/DetectorWinnowing.cpp \
    cpp-engine/Documento.cpp \
    cpp-engine/DocumentoTexto.cpp \
    cpp-engine/ExcepcionPlagio.cpp \
    cpp-engine/GestorLog.cpp \
    cpp-engine/UtilidadesJson.cpp \
    -o cpp-engine/plagio
EXPOSE 3000
CMD ["npm", "start"]
