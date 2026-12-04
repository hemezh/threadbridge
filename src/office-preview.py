"""Bounded text-only OOXML preview, using Python's standard library; no macros."""
import json
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

LIMIT = 60000
remaining = LIMIT

def emit(value):
    global remaining
    value = str(value)
    if remaining > 0:
        print(value[:remaining])
        remaining -= len(value) + 1

def local(tag):
    return tag.rsplit('}', 1)[-1]

def parse(archive, name):
    info = archive.getinfo(name)
    if info.file_size > 8 * 1024 * 1024:
        raise ValueError('Office XML part exceeds preview limit')
    data = archive.read(name)
    if b'<!DOCTYPE' in data or b'<!ENTITY' in data:
        raise ValueError('XML entities are not supported')
    return ET.fromstring(data)

with zipfile.ZipFile(sys.argv[1]) as archive:
    if len(archive.infolist()) > 10000 or sum(x.file_size for x in archive.infolist()) > 100 * 1024 * 1024:
        raise ValueError('Expanded Office document exceeds preview limit')
    names = archive.namelist()
    if 'word/document.xml' in names:
        for paragraph in parse(archive, 'word/document.xml').iter():
            if local(paragraph.tag) == 'p':
                emit(''.join(n.text or '' for n in paragraph.iter() if local(n.tag) == 't'))
    elif 'xl/workbook.xml' in names:
        shared = []
        if 'xl/sharedStrings.xml' in names:
            shared = [''.join(n.text or '' for n in item.iter() if local(n.tag) == 't') for item in parse(archive, 'xl/sharedStrings.xml')]
        sheets = [n.attrib.get('name', '') for n in parse(archive, 'xl/workbook.xml').iter() if local(n.tag) == 'sheet']
        emit('Workbook sheet names: ' + json.dumps(sheets))
        for name in sorted(n for n in names if re.fullmatch(r'xl/worksheets/sheet\d+\.xml', n)):
            if remaining <= 0:
                break
            emit(name)
            for row in parse(archive, name).iter():
                if local(row.tag) != 'row':
                    continue
                cells = []
                for cell in row:
                    value = next((n.text or '' for n in cell if local(n.tag) == 'v'), '')
                    if cell.attrib.get('t') == 's':
                        value = shared[int(value)] if value else ''
                    if cell.attrib.get('t') == 'inlineStr':
                        value = ''.join(n.text or '' for n in cell.iter() if local(n.tag) == 't')
                    formula = next((n.text for n in cell if local(n.tag) == 'f'), None)
                    cells.append({'cell': cell.attrib.get('r'), 'value': value, **({'formula': formula} if formula else {})})
                emit(json.dumps(cells, ensure_ascii=False))
    else:
        slides = sorted((n for n in names if re.fullmatch(r'ppt/slides/slide\d+\.xml', n)), key=lambda n: int(re.search(r'(\d+)\.xml', n).group(1)))
        for name in slides:
            if remaining <= 0:
                break
            emit(name)
            emit('\n'.join(n.text or '' for n in parse(archive, name).iter() if local(n.tag) == 't'))
    if remaining <= 0:
        print('\n[Preview truncated; inspect original file for the rest.]')
