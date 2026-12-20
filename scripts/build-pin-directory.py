"""Offline build. Pass India Post offices CSV and the OGD PIN boundary GeoJSON.
Office snapshot https://github.com/dropdevrahul/pincodes-india/blob/main/pincode.csv
Boundaries https://github.com/purushottammohanty/indiapost-gis/tree/HEAD/_raw
Source: Department of Posts, Government of India, GODL-India.
Input SHA-256 for this snapshot
  offices 84af12fa29adddedfa9addcf46546000d89d2e2899b2993dc88050fafc8861e2
  boundaries fda259ea5e9a44ad992080f9edb9b21d81e4dc64d27a1812436943d956661947
Requires Shapely 2 for generation only. Never use office coordinates as store locations.
"""
import collections
import csv
import json
import re
import sys
from pathlib import Path
from shapely.geometry import shape

def name(s):
    return re.sub(r'\s+(?:G\.?P\.?O|[BHS]\.?O)\.?$', '', s.strip(), flags=re.I).strip()

def valid(value):
    return bool(re.fullmatch('[1-9][0-9]{5}', value))

def build(offices, boundaries):
    postal = collections.defaultdict(list)
    with open(offices, encoding='utf-8-sig') as source:
        for r in csv.DictReader(source):
            if valid(r['Pincode']) and name(r['OfficeName']).upper() != 'TEST OFFICE':
                postal[r['Pincode']].append(r)
    points = {}
    with open(boundaries, encoding='utf-8-sig') as source:
        for line in source:
            if not line.lstrip().startswith('{ "type": "Feature",'):
                continue
            feature = json.loads(line.strip().rstrip(','))
            pin = str(feature['properties']['Pincode']).strip()
            if not valid(pin) or not feature['geometry']:
                continue
            geometry = shape(feature['geometry'])
            poly = max(getattr(geometry,'geoms',[geometry]),key=lambda p:p.area)
            if poly.is_empty or poly.area <= points.get(pin,(0,))[0]:
                continue
            point = poly.representative_point()
            if 6 < point.y < 38 and 67 < point.x < 99:
                points[pin]=(poly.area,round(point.y,5),round(point.x,5),name(feature['properties']['Office_Name'] or ''))
    out={}
    for pin, records in sorted(postal.items()):
        state,district = collections.Counter((r['StateName'].strip().title(),r['District'].strip().title()) for r in records).most_common(1)[0][0]
        offices=list(dict.fromkeys(name(r['OfficeName']) for r in records))
        _,lat,lon,office=points.get(pin,(0,None,None,''))
        out[pin]=[state,district,office or offices[0],lat,lon,offices]
    mapped=sum(v[3] is not None for v in out.values())
    if len(out)<19000 or mapped<18000 or len(set(v[0] for v in out.values()))!=36:
        raise ValueError('Incomplete directory or incompatible source layout')
    target=Path(__file__).with_name('india-pins.json')
    target.write_text(json.dumps(out,ensure_ascii=False,separators=(',',':')),encoding='utf-8')
    print(len(out),'directory entries,',mapped,'boundary matches,',len(points.keys()-postal.keys()),'boundary-only PINs')
if __name__=='__main__':
    build(*sys.argv[1:])
