// One process owns the models. Each caption window and each final turn
// has a fresh decoder, even when the preceding request was cancelled.
#include <stdint.h>
#include <stdio.h>
#include "tinyasr.h"

int main(void) {
    char error[512] = {0}, vocabulary[4097] = {0};
    tinyasr_models *models = tinyasr_load_file("model", "vad", error, sizeof error);
    if (!models) return 1;
    FILE *terms = fopen("vocabulary.txt", "rb");
    if (terms) {
        size_t length = fread(vocabulary, 1, sizeof vocabulary - 1, terms);
        vocabulary[length] = 0;
        fclose(terms);
    }
    uint32_t size;
    while (fread(&size, sizeof size, 1, stdin)) {
        if (!size || size % 2 || size > 121 * 32000) return 2;
        tinyasr_file *file = tinyasr_file_new(models, "en", 4, error, sizeof error);
        if (!file) return 3;
        tinyasr_file_set_context(file, vocabulary, NULL, NULL, 0);
        while (size) {
            int16_t raw[16000];
            float pcm[16000];
            size_t count = size > sizeof raw ? 16000 : size / 2;
            if (fread(raw, sizeof *raw, count, stdin) != count) return 4;
            for (size_t i = 0; i < count; i++) pcm[i] = raw[i] / 32768.0f;
            tinyasr_file_push(file, pcm, count);
            size -= count * 2;
            if (!size) tinyasr_file_finish(file);
            const char *words;
            while ((words = tinyasr_file_next(file))) puts(words);
        }
        tinyasr_file_free(file);
        puts("");
        if (fflush(stdout)) return 5;
    }
    tinyasr_free(models);
    return 0;
}
