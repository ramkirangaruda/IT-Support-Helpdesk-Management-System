FROM python:3.12-slim
WORKDIR /app
RUN groupadd --system --gid 1001 appgroup \
 && useradd  --system --create-home --uid 1001 --gid appgroup appuser
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --chown=appuser:appgroup . .
USER appuser
# Pre-fetch the default ONNX embedding model (all-MiniLM-L6-v2) into the image so the
# first KB sync doesn't need internet access. Skipped harmlessly if it can't download.
RUN python -c "from chromadb.utils.embedding_functions import DefaultEmbeddingFunction as D; D()(['warmup'])" || true
EXPOSE 8001
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8001"]
